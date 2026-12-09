"""Transport adapters use object keys and files, independent of projects and HTTP."""
from contextlib import closing
from pathlib import Path
import posixpath
import shutil
from typing import Protocol, runtime_checkable
from urllib.parse import quote


class BlobAdapter(Protocol):
    def upload(self, source: Path, key: str): ...
    def download(self, key: str, target: Path): ...
    def delete(self, key: str): ...


@runtime_checkable
class DirectObjectAdapter(BlobAdapter, Protocol):
    def signed_url(self, key: str, expires: int, *, content_type: str | None = None) -> str: ...
    def put(self, key: str, content: bytes, content_type: str): ...
    def stream(self, key: str): ...


class LocalFiles:
    def __init__(self, resolve):
        self.resolve = resolve

    def upload(self, source, key):
        target = self.resolve(key)
        if Path(source).resolve() != target:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)

    def download(self, key, target):
        shutil.copyfile(self.resolve(key), target)

    def delete(self, key):
        self.resolve(key).unlink(missing_ok=True)


class S3Files:
    def __init__(self, client, bucket):
        self.client = client
        self.bucket = bucket

    def upload(self, source, key):
        self.client().upload_file(str(source), self.bucket, key)

    def download(self, key, target):
        self.client().download_file(self.bucket, key, str(target))

    def delete(self, key):
        self.client().delete_object(Bucket=self.bucket, Key=key)

    def signed_url(self, key, expires, *, content_type=None):
        parameters = {'Bucket': self.bucket, 'Key': key}
        operation = 'get_object'
        if content_type is not None:
            operation = 'put_object'
            parameters['ContentType'] = content_type
        return self.client().generate_presigned_url(operation, Params=parameters, ExpiresIn=expires)

    def put(self, key, content, content_type):
        self.client().put_object(Bucket=self.bucket, Key=key, Body=content, ContentType=content_type)

    def stream(self, key):
        return self.client().get_object(Bucket=self.bucket, Key=key)['Body']


class WebDAVFiles:
    def __init__(self, client, root):
        self.client = client
        self.root = root.rstrip('/')

    def upload(self, source, key):
        with self.client() as client:
            directory = self.root
            for part in key.split('/')[:-1]:
                directory += '/' + quote(part, safe='')
                response = client.request('MKCOL', directory)
                if response.status_code not in (201, 204, 405):
                    response.raise_for_status()
            with open(source, 'rb') as stream:
                client.put(self.root + '/' + quote(key, safe='/'), content=stream).raise_for_status()

    def download(self, key, target):
        with self.client() as client, client.stream('GET', self.root + '/' + quote(key, safe='/')) as response:
            response.raise_for_status()
            with target.open('xb') as stream:
                for chunk in response.iter_bytes():
                    stream.write(chunk)

    def delete(self, key):
        with self.client() as client:
            response = client.delete(self.root + '/' + quote(key, safe='/'))
            if response.status_code != 404:
                response.raise_for_status()


class SFTPFiles:
    def __init__(self, connection, root):
        self.connection = connection
        self.root = root

    def upload(self, source, key):
        remote = posixpath.join(self.root, key)
        directory = posixpath.dirname(remote)
        with closing(self.connection()) as ssh, ssh.open_sftp() as client:
            parent = '/' if directory.startswith('/') else ''
            for part in filter(None, directory.split('/')):
                parent = posixpath.join(parent, part)
                try:
                    client.stat(parent)
                except FileNotFoundError:
                    client.mkdir(parent)
            client.put(str(source), remote)

    def download(self, key, target):
        with closing(self.connection()) as ssh, ssh.open_sftp() as client:
            client.get(posixpath.join(self.root, key), str(target))

    def delete(self, key):
        with closing(self.connection()) as ssh, ssh.open_sftp() as client:
            try:
                client.remove(posixpath.join(self.root, key))
            except FileNotFoundError:
                pass
