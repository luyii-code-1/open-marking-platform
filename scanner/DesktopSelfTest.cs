using System.IO;
using System.Text.Json;

namespace OMP.Scanner;

internal static class DesktopSelfTest
{
    private static JsonElement Json(object? value)=>JsonSerializer.SerializeToElement(value);
    private static void Check(bool value,string message){if(!value)throw new InvalidOperationException(message);}
    private static void Checkpoint(string name,object? result=null){Console.WriteLine(JsonSerializer.Serialize(new{checkpoint=name,result}));Console.Out.Flush();}
    public static async Task Run(string[] args)
    {
        if(args.Length is not (10 or 11 or 12))throw new ArgumentException("Desktop self-test: server root front back project username password python-or-dash repository [first-side]");
        var firstSide=args.Length>=11?args[10]:"front";
        if(firstSide is not ("front" or "back"))throw new ArgumentException("Invalid first side");
        var root=Path.GetFullPath(args[2]);Directory.CreateDirectory(root);var queue=new LocalQueue(root);
        var python=args[8]=="-"?null:args[8];var repository=args[9];
        RecognitionWorker Worker()=>new(root,python,repository);
        string normalized;using(var address=new ApiClient(args[1]))normalized=address.ServerUrl;
        if(args[6]=="pair-code")
        {
            var uri="omp-scanner://connect?server="+Uri.EscapeDataString(args[1])+"&code="+Uri.EscapeDataString(args[7]);
            Check(PairingActivation.Parse(uri).Server==normalized,"Protocol URI parsed another server.");
            foreach(var bad in new[]{"file:///tmp",uri+"&code=duplicate","omp-scanner://connect?server=https%3A%2F%2Fuser%3Apassword%40example.com&code=ABCDEFGHJKLM", "omp-scanner://connect?server=http%3A%2F%2Fexample.com&code=ABCDEFGHJKLM"})
            {
                var rejected=false;try{PairingActivation.Parse(bad);}catch(ArgumentException){rejected=true;}Check(rejected,"Invalid activation URI accepted.");
            }
            var channel=".SelfTest."+Guid.NewGuid().ToString("N");using var signal=new ManualResetEventSlim();
            using(var primary=new DesktopInstance(channel))
            {
                Check(primary.Primary,"Self-test instance is not primary.");primary.Activated=value=>{if(value==uri)signal.Set();};var listener=primary.Listen();
                using var secondary=new DesktopInstance(channel);Check(!secondary.Primary,"Duplicate desktop instance was allowed.");secondary.Forward(uri).GetAwaiter().GetResult();Check(signal.Wait(TimeSpan.FromSeconds(5)),"Activation did not reach primary instance.");
            }
        }
        try
        {
            using(var online=new DesktopController(queue,Worker(),selfTest:true))
            {
                await online.Invoke("connect",args[6]=="pair-code"?Json(new{server_url=args[1],pairing_code=args[7]}):Json(new{server_url=args[1],username=args[6],password=args[7]}));
                await online.Invoke("downloadProject",Json(new{project_id=args[5]}));await online.Close();
            }
            Checkpoint("ready_for_offline");await Console.In.ReadLineAsync();
            string batchId,bulkId="";
            using(var worker=Worker())
            using(var offline=new DesktopController(new LocalQueue(root),worker,selfTest:true))
            {
                var state=Json(await offline.Invoke("state",Json(new{}))!);Check(!state.GetProperty("online").GetBoolean(),"Restart should start with cached metadata before a connection.");
                Check(!state.GetProperty("session_open").GetBoolean(),"Startup bypassed server selection.");
                await offline.Invoke("enterOffline",Json(new{}));
                var group=state.GetProperty("package").GetProperty("groups")[0];
                Check(!group.GetProperty("template").GetProperty("questions")[0].TryGetProperty("answer",out _),"Device cache contains an answer key.");
                var tags=state.GetProperty("package").TryGetProperty("room_tags",out var tagList)?tagList.EnumerateArray().Where(t=>!t.TryGetProperty("group_id",out var gid)||gid.GetString()==group.GetProperty("id").GetString()).Select(t=>t.GetProperty("id").GetString()).ToArray():[];
                var created=Json(await offline.Invoke("createBatch",Json(new{group_id=group.GetProperty("id").GetString(),name="离线重启验证",capture_mode="duplex",first_side=firstSide,room_tag_ids=tags}))!);
                batchId=created.GetProperty("id").GetString()!;var batch=queue.Batches().Single(b=>b.Id==batchId);
                using(var savedTags=JsonDocument.Parse(batch.RoomTagsJson))Check(savedTags.RootElement.GetArrayLength()==tags.Length,"Offline batch tags were lost.");
                foreach(var file in firstSide=="back"?new[]{args[4],args[3]}:new[]{args[3],args[4]})
                {
                    using var image=System.Drawing.Image.FromFile(file);var page=queue.AddPage(batch,"auto",image);Check(page.Status=="pending",page.Error);
                    var result=await worker.Recognize(batch,page);queue.PageRecognized(page.CaptureId,result.GetRawText());
                }
                var pairs=JsonDocument.Parse(queue.PairLocally(batch));Check(pairs.RootElement[0].GetProperty("candidate_number").GetString()=="123","Offline candidate recognition failed.");
                Check(queue.Pages(batchId).Count==2,"Offline queue lost a page.");
                var review=Json(await offline.Invoke("roomReview",Json(new{batch_id=batchId})));
                Check(review.GetArrayLength()==1&&review[0].GetProperty("candidate").GetString()=="123"&&review[0].GetProperty("absent").ValueKind==JsonValueKind.False,"Room review identity or absence flag is incorrect: "+review.GetRawText());
                var sides=review[0].GetProperty("sides");Check(sides.GetArrayLength()==2,"Room review lost a side.");
                foreach(var side in sides.EnumerateArray()){
                    var id=side.GetProperty("id").GetString();
                    var original=Json(await offline.Invoke("originalPage",Json(new{batch_id=batchId,page_id=id})));
                    Check(Convert.FromBase64String(original.GetProperty("url").GetString()!.Split(',')[1]).SequenceEqual(File.ReadAllBytes(queue.Pages(batchId).Single(p=>p.CaptureId==id).Path)),"Original scan differs from saved file.");
                }
                var frontId=review[0].GetProperty("id").GetString();
                var corrected=Json(await offline.Invoke("correctAnswer",Json(new{batch_id=batchId,page_id=frontId,candidate_number="023",absent=true})));
                Check(corrected[0].GetProperty("candidate").GetString()=="023"&&corrected[0].GetProperty("absent").GetBoolean(),"Offline correction failed.");
                await offline.Invoke("correctAnswer",Json(new{batch_id=batchId,page_id=frontId,candidate_number="023",absent=false}));
                var firstQuestion=JsonDocument.Parse(batch.TemplateJson).RootElement.GetProperty("questions")[0];
                var preview=Json(await offline.Invoke("preview",Json(new{batch_id=batchId,page_id=queue.Pages(batchId).First(p=>p.Side=="front").CaptureId,question_id=firstQuestion.GetProperty("id").GetString()})));
                using(var imageStream=new MemoryStream(Convert.FromBase64String(preview.GetProperty("url").GetString()!.Split(',')[1])))
                using(var thumbnail=System.Drawing.Image.FromStream(imageStream))Check(thumbnail.Width==360&&thumbnail.Height==172,"Local question preview did not merge all regions.");
                if(args.Length==12)
                {
                    var bulk=Json(await offline.Invoke("createBatch",Json(new{group_id=group.GetProperty("id").GetString(),name="连续缓冲采集验证",capture_mode="duplex",first_side=firstSide,local_group_id=Guid.NewGuid().ToString(),room_tag_ids=Array.Empty<string>()}))!);
                    bulkId=bulk.GetProperty("id").GetString()!;
                    var bulkBatch=queue.Batches().Single(b=>b.Id==bulkId);
                    await offline.Capture(bulkBatch,async receive=>{
                        var fronts=new[]{args[3],args[3],args[11]};
                        for(var index=0;index<3;index++)
                        {
                            using var front=System.Drawing.Image.FromFile(fronts[index]);
                            using var back=System.Drawing.Image.FromFile(args[4]);
                            if(index==0){using var graphics=System.Drawing.Graphics.FromImage(front);graphics.Clear(System.Drawing.Color.White);}
                            if(firstSide=="front"){await receive(front);await receive(back);}
                            else{await receive(back);await receive(front);}
                        }
                    },"auto");
                    var saved=Json(await offline.Invoke("state",Json(new{batch_id=bulkId,page_scope="room"})));
                    Check(saved.GetProperty("page_total").GetInt32()==6,"Continuous acquisition stopped at an invalid sheet.");
                    Check(saved.GetProperty("pages").EnumerateArray().Select(p=>p.GetProperty("batch_id").GetString()).Distinct().Count()==3,"Continuous acquisition lost a sheet.");
                    Check(saved.GetProperty("pages").EnumerateArray().Count(p=>p.GetProperty("side").GetString()=="front")==3,"Continuous acquisition lost front pages.");
                    var manual=Json(await offline.Invoke("createBatch",Json(new{group_id=group.GetProperty("id").GetString(),name="手动停止验证",capture_mode="duplex",first_side=firstSide,room_tag_ids=Array.Empty<string>()}))!);
                    var manualBatch=queue.Batches().Single(b=>b.Id==manual.GetProperty("id").GetString());
                    await offline.Capture(manualBatch,async receive=>{
                        using var front=System.Drawing.Image.FromFile(args[3]);
                        using(var graphics=System.Drawing.Graphics.FromImage(front))graphics.Clear(System.Drawing.Color.White);
                        await receive(front);
                        await offline.Invoke("stop",Json(new{}));
                        await receive(front);
                    },"auto");
                    Check(queue.Pages(manualBatch.Id).Count==1,"Manual stop continued receiving images or lost its saved page.");
                }
                await offline.Close();
            }
            Checkpoint("offline_processed",new{batch_id=batchId,pages=2});await Console.In.ReadLineAsync();
            using(var resumed=new DesktopController(new LocalQueue(root),Worker(),selfTest:true))
            {
                await resumed.Invoke("enterOffline",Json(new{}));
                var deadline=DateTime.UtcNow.AddSeconds(90);
                while(resumed.Processing&&DateTime.UtcNow<deadline)await Task.Delay(100);
                Check(!resumed.Processing,"Recognition queue did not resume after restart.");
                if(bulkId.Length>0)
                {
                    var bulk=queue.Batches().Single(b=>b.Id==bulkId);
                    var related=queue.Batches().Where(b=>b.GroupId==bulk.GroupId&&b.RoomTagsJson==bulk.RoomTagsJson).ToArray();
                    Check(related.Length==4&&related.Count(b=>b.Status=="frozen")==2&&related.Count(b=>b.Status=="local_paired")==2,"Invalid sheet blocked later sheets or recovery failed.");
                }
                Check(queue.Batches().Single(b=>b.Id==batchId).Status=="local_paired","Restart lost the local pairing state.");
                await resumed.Tick();Check(queue.Pages(batchId).All(p=>p.Status=="pending"),"Connection uploaded local pages without confirmation.");
                await resumed.Invoke("upload",Json(new{batch_id=batchId}));
                for(var i=0;i<300&&queue.Batches().Single(b=>b.Id==batchId).Status=="local_paired";i++)await Task.Delay(100);
                Check(queue.Batches().Single(b=>b.Id==batchId).Status=="paired","Resumed batch was not committed: "+queue.Batches().Single(b=>b.Id==batchId).Error);
                Check(queue.Pages(batchId).All(p=>p.Status=="uploaded"),"Upload acknowledgement was lost.");
                if(bulkId.Length>0)
                {
                    var bulk=queue.Batches().Single(b=>b.Id==bulkId);
                    var scopeKey=OnlineWorkspace.ScopeKeyForLocal(bulk);
                    var scope=Json(new{group_id=bulk.GroupId,scope_key=scopeKey,batch_id=bulkId});
                    var snapshot=Json(await resumed.Invoke("state",scope));
                    var plan=snapshot.GetProperty("normal_upload_summary");
                    Check(plan.GetProperty("uploadable_sheets").GetInt32()==2,"Normal upload did not find both complete papers: "+plan.GetRawText());
                    Check(plan.GetProperty("remaining_pending_sheets").GetInt32()==1,"Normal upload did not retain the invalid paper: "+plan.GetRawText());
                    await resumed.Invoke("uploadNormal",scope);
                    JsonElement job=default;
                    for(var i=0;i<300;i++)
                    {
                        job=Json(await resumed.Invoke("state",scope)).GetProperty("batch_job");
                        if(job.ValueKind==JsonValueKind.Object&&job.GetProperty("completed").GetBoolean())break;
                        await Task.Delay(100);
                    }
                    Check(job.ValueKind==JsonValueKind.Object&&job.GetProperty("succeeded_count").GetInt32()==2,"Normal upload did not confirm both eligible papers: "+job.GetRawText());
                    var bulkSheets=queue.Batches().Where(b=>OnlineWorkspace.ScopeKeyForLocal(b)==scopeKey).ToArray();
                    Check(bulkSheets.Length==3&&bulkSheets.Count(b=>b.Status=="paired")==2,"Normal upload changed the logical batch or its eligible count.");
                    Check(bulkSheets.Any(b=>b.Status=="frozen"&&queue.Pages(b.Id).All(p=>File.Exists(p.Path))),"The invalid paper and its original files should remain in the queue.");
                }
                await resumed.Close();
            }
            Checkpoint("passed",new{batch_id=batchId,continuous_pages=bulkId.Length>0?6:0,invalid_sheet_continued=bulkId.Length>0,scope="offline restart, continuous capture, queued recognition and explicit signed upload"});
        }
        finally
        {
            try{using var identity=new DeviceIdentity(normalized,Path.Combine(root,"devices"),create:false,selfTest:true);identity.DeleteTestKey();}catch(InvalidOperationException){}
        }
    }
}
