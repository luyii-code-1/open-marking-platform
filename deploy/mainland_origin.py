"""Build the private origin's Caddy matcher from the site's country database."""
from ipaddress import collapse_addresses

import maxminddb


def mainland_matcher(reader):
    networks = {4: [], 6: []}
    for network, record in reader:
        if record.get('country', {}).get('iso_code') == 'CN':
            if not network.prefixlen:
                raise ValueError('A country entry cannot cover an entire address family')
            networks[network.version].append(network)
    if not all(networks.values()):
        raise ValueError('The country database must include mainland IPv4 and IPv6 networks')
    prefixes = [str(net) for group in networks.values() for net in collapse_addresses(group)]
    return '@outside_mainland not client_ip ' + ' '.join(prefixes)


if __name__ == '__main__':
    from server.db import ROOT
    from server.http_geoip import GeoIP

    with maxminddb.open_database(GeoIP(ROOT).path) as database:
        print(mainland_matcher(database))
