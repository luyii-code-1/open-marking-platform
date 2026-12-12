using Microsoft.Data.Sqlite;
using System.IO;
using System.Security.Cryptography;
using System.Text;

namespace OMP.Scanner;

public sealed partial class LocalQueue
{
    private static void EnsureBatchIndexes(SqliteConnection db)
    {
        using var command = db.CreateCommand();
        command.CommandText = """
            CREATE TABLE IF NOT EXISTS batch_templates(digest TEXT PRIMARY KEY, body TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS batches_template ON batches(template_key);
            CREATE INDEX IF NOT EXISTS batches_project ON batches(server_url,project_id,group_id);
            CREATE INDEX IF NOT EXISTS batches_group ON batches(server_url,group_id,status);
            CREATE INDEX IF NOT EXISTS batches_first_candidate
                ON batches(server_url,group_id,json_extract(local_pairs_json,'$[0].candidate_number'))
                WHERE status IN ('local_paired','paired') AND json_valid(local_pairs_json);
            CREATE INDEX IF NOT EXISTS batches_multi
                ON batches(server_url,group_id)
                WHERE status IN ('local_paired','paired') AND json_valid(local_pairs_json)
                  AND json_array_length(local_pairs_json)>1;
            CREATE TRIGGER IF NOT EXISTS remove_batch_template AFTER DELETE ON batches
            WHEN OLD.template_key IS NOT NULL
            BEGIN
                DELETE FROM batch_templates WHERE digest=OLD.template_key
                  AND NOT EXISTS(SELECT 1 FROM batches WHERE template_key=OLD.template_key);
            END;
            CREATE TRIGGER IF NOT EXISTS replace_batch_template AFTER UPDATE OF template_key ON batches
            WHEN OLD.template_key IS NOT NULL AND OLD.template_key IS NOT NEW.template_key
            BEGIN
                DELETE FROM batch_templates WHERE digest=OLD.template_key
                  AND NOT EXISTS(SELECT 1 FROM batches WHERE template_key=OLD.template_key);
            END;
            """;
        command.ExecuteNonQuery();
    }

    // Names and roster membership are read from the cached project package.
    // Recognition must keep the exact template used at capture time, even after a refresh.
    private void WriteBatchTemplate(BatchRow batch, bool templateOnly)
    {
        var key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(batch.TemplateJson)));
        using var db = Open();
        using var tx = db.BeginTransaction();
        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "INSERT OR IGNORE INTO batch_templates(digest,body) VALUES($key,$template)";
        cmd.Parameters.AddWithValue("$key", key);
        cmd.Parameters.AddWithValue("$template", batch.TemplateJson);
        cmd.ExecuteNonQuery();
        cmd.Parameters.Clear();
        cmd.Parameters.AddWithValue("$key", key);
        cmd.Parameters.AddWithValue("$id", batch.Id);
        if (templateOnly)
            cmd.CommandText = "UPDATE batches SET template_key=$key WHERE id=$id";
        else
        {
            cmd.CommandText = """
                UPDATE batches SET project_id=$project,subject_id=$subject,config_sha256=$hash,template_key=$key,
                    roster_mode=$mode,local_pairs_json=$pairs,room_tags_json=$tags,local_group_id=$local,expected_count=$count
                WHERE id=$id
                """;
            cmd.Parameters.AddWithValue("$project", batch.ProjectId);
            cmd.Parameters.AddWithValue("$subject", batch.SubjectId);
            cmd.Parameters.AddWithValue("$hash", batch.ConfigSha256);
            cmd.Parameters.AddWithValue("$mode", batch.RosterMode);
            cmd.Parameters.AddWithValue("$pairs", batch.LocalPairsJson);
            cmd.Parameters.AddWithValue("$tags", batch.RoomTagsJson);
            cmd.Parameters.AddWithValue("$local", batch.LocalGroupId);
            cmd.Parameters.AddWithValue("$count", batch.ExpectedCount);
        }
        if (cmd.ExecuteNonQuery() != 1) throw new InvalidDataException("扫描批次已变更，请重新打开批次。");
        tx.Commit();
    }

    internal BatchRow? FindBatch(string id, string server, string? group = null, string? project = null) =>
        Batches(server, project, group, id).SingleOrDefault();

    internal bool HasPairedCandidate(BatchRow batch, string number)
    {
        using var db = Open();
        using var cmd = db.CreateCommand();
        // Independent sheets use the first number. Older multi-sheet batches can have more.
        cmd.CommandText = """
            SELECT EXISTS(
                SELECT 1 FROM batches INDEXED BY batches_first_candidate WHERE server_url=$server AND group_id=$group AND id<>$id
                  AND status IN ('local_paired','paired') AND json_valid(local_pairs_json)
                  AND json_extract(local_pairs_json,'$[0].candidate_number')=$number
                UNION ALL
                SELECT 1 FROM batches b INDEXED BY batches_multi, json_each(b.local_pairs_json) pair
                  WHERE b.server_url=$server AND b.group_id=$group AND b.id<>$id
                  AND b.status IN ('local_paired','paired') AND json_valid(b.local_pairs_json)
                  AND json_array_length(b.local_pairs_json)>1 AND json_extract(pair.value,'$.candidate_number')=$number
            )
            """;
        cmd.Parameters.AddWithValue("$server", batch.ServerUrl);
        cmd.Parameters.AddWithValue("$group", batch.GroupId);
        cmd.Parameters.AddWithValue("$id", batch.Id);
        cmd.Parameters.AddWithValue("$number", number);
        return Convert.ToBoolean(cmd.ExecuteScalar());
    }
}
