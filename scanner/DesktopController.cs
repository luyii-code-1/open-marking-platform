using System.Drawing;
using System.Threading.Channels;
using System.Collections.Concurrent;
using System.Drawing.Imaging;
using System.IO;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;
using NAPS2.Scan;
using FileDialog=Microsoft.Win32.OpenFileDialog;

namespace OMP.Scanner;

public sealed class DesktopController : IDisposable
{
    public const string Protocol="omp-scanner-4";
    private readonly LocalQueue _queue;
    private readonly RecognitionWorker _worker;
    private readonly PersistentDeviceHost _deviceHost = new();
    private readonly ScannerDiagnostics _diagnostics;
    private readonly bool _selfTest;
    private readonly string _clientVariant;
    private readonly string _clientVersion;
    private readonly object _updateLock=new();
    private long _updateEpoch;
    private CancellationTokenSource? _updateCts;
    private Task? _updateTask;
    private UpdateSnapshot _updateState;
    private sealed record Plugin(string Id,string Path);
    private sealed record Preferences(string Driver,string? PluginId,List<Plugin> Plugins,JsonElement? Device);
    private Preferences _prefs = new("Twain",null,[],null);
    private string? Executable()
    {
        if(_driver!="external")return null;
        var plugin=_prefs.Plugins.Find(p=>p.Id==_prefs.PluginId);
        if(plugin==null || !File.Exists(plugin.Path))throw new IOException("请重新选择扫描插件程序，当前文件不可用。");
        return plugin.Path;
    }
    private void PersistDevices()=>Save(Path.Combine(_queue.Root,"device-plugins.json"),JsonSerializer.Serialize(_prefs));
    private void Switch(string driver,string? id)
    {
        if(driver is "Hi5100S" or "market") { driver = "Twain"; id = null; }
        if(driver is not ("Twain" or "Wia" or "Escl" or "external"))throw new ArgumentException("驱动接口无效");
        if(driver=="external" && id!=null && !_prefs.Plugins.Any(p=>p.Id==id))throw new ArgumentException("插件未登记");
        if(driver!="external")id=null;
        if(driver==_driver && id==_prefs.PluginId)return;
        _driver=driver;
        _devices=[];
        _prefs=_prefs with {Driver=driver,PluginId=id,Device=null};
        PersistDevices();
        _ = _deviceHost.ResetAsync();
    }
    private string _driver="Twain";
    private readonly SemaphoreSlim _uploadGate=new(1,1);
    private readonly CancellationTokenSource _lifetime=new();
    private readonly ConcurrentDictionary<string,JsonElement> _packages=new();
    private readonly Channel<(BatchRow Batch,PageRow Page)> _recognitionJobs=Channel.CreateUnbounded<(BatchRow,PageRow)>(new UnboundedChannelOptions{SingleReader=true});
    private readonly Task _recognitionTask;
    private readonly object _recognitionDiagnosticsLock=new();
    private ScannerDiagnosticScope? _recognitionDiagnosticScope;
    private int _recognizedForDiagnostics;
    private readonly Dictionary<string,int> _recognitionFailuresForDiagnostics=new();
    private readonly Dictionary<string,string> _recognitionFailureDetails=new();
    private int _processingCount;
    private int _activeRequests;
    private int _activeUploadRequests;
    private Task? _roomUploadTask;
    private readonly ConcurrentDictionary<string,byte> _queuedPages=new();
    private bool _sessionOpen;
    private readonly List<string> _servers=[];
    public bool Processing=>Volatile.Read(ref _processingCount)>0;
    private JsonElement[] _devices=[];
    private ApiClient? _api;
    private CancellationTokenSource? _captureCancel;
    private volatile bool _captureStopping;
    private volatile bool _captureStopOnFatalError;
    private volatile string? _captureFatalStopReason;
    private volatile CaptureCapacity? _captureCapacity;
    private volatile string? _captureCapacityError;
    private readonly object _captureCapacityLock = new();
    private long _lastCapacityCheck;
    private readonly ConcurrentDictionary<string, byte> _activeCapturePages = new();
    private sealed class CandidateRecognitionIssueException(string message) : InvalidOperationException(message);
    private long _lastThrottledNotifyAt;
    private Task<string?>? _capture;
    private string _server="",_defaultServer="",_project="",_message="";
    private sealed record CaptureIssue(string GroupId,string ScopeKey,string Message);
    private volatile CaptureIssue? _captureIssue;
    private bool _online,_tickRunning,_revoked,_disposed,_connecting,_recoveryOnly;
    private long _projectEpoch,_lastOnlineProbeAt,_lastUpdateCheckAt,_lastWebBuildCheckAt;
    private string _loadedWebBuild="",_latestWebBuild="",_latestWebBuildNumber="";
    private int _checkingWebBuild;
    private readonly ConcurrentDictionary<string,RemoteGroupSnapshot> _remoteGroups=new();
    private readonly ConcurrentDictionary<string,byte> _deletedServerBatches=new();
    private readonly object _batchJobLock=new();
    private readonly object _pairLock=new();
    private CancellationTokenSource? _batchJobCts;
    private Task? _batchJobTask;
    private BatchJobSnapshot? _batchJob;
    public Action<string>? NavigateRequested {get;set;}
    public Action? Changed {get;set;}
    public bool Capturing=>_captureCancel is not null;
    public bool Stopping=>_captureStopping;
    public string Server=>_server;
    public ScanCaptureSettings ScanSettings {get;private set;}=new();
    public DesktopController(LocalQueue? queue=null,RecognitionWorker? worker=null,bool selfTest=false)
    {
        _queue=queue??new LocalQueue();_worker=worker??new RecognitionWorker(_queue.Root);_selfTest=selfTest;
        var path=Path.Combine(_queue.Root,"desktop-settings.json");
        if(File.Exists(path))
        {
            using var saved=JsonDocument.Parse(File.ReadAllText(path));_server=Text(saved.RootElement,"server_url");_project=Text(saved.RootElement,"project_id");
            _defaultServer=Text(saved.RootElement,"default_server_url",_server);
            if(saved.RootElement.TryGetProperty("servers",out var servers))_servers.AddRange(servers.EnumerateArray().Select(v=>v.GetString()!).Where(v=>!string.IsNullOrEmpty(v)));
        }
        var settings=Path.Combine(_queue.Root,"scan-capture-settings.json");
        if(File.Exists(settings))ScanSettings=ScanCaptureSettings.DeserializeOrMigrate(File.ReadAllText(settings));
        _worker.SetConcurrency(ScanSettings.ResolveRecognitionTarget());
        var preferences=Path.Combine(_queue.Root,"device-plugins.json");
        if(File.Exists(preferences)){
            _prefs=JsonSerializer.Deserialize<Preferences>(File.ReadAllText(preferences))??_prefs;
            if(_prefs.Driver is "Hi5100S" or "market")
            {
                _prefs = _prefs with { Driver = "Twain", PluginId = null, Device = null };
                PersistDevices();
            }
            _driver=_prefs.Driver;
            if(_prefs.Device is JsonElement device)_devices=[device];
        }
        _clientVariant=ClientUpdate.InstalledVariant;
        _clientVersion=ClientUpdate.InstalledVersion;
        _updateState=ClientUpdate.Initial(_clientVariant,_clientVersion);
        _diagnostics=new ScannerDiagnostics(_queue.Root,_clientVersion,selfTest);
        _diagnostics.Select(_server);
        LoadPackages();
        RecoverSpoolDirectories();
        _recognitionTask=Task.Run(ProcessRecognition);
    }

    private static string Text(JsonElement value,string key,string fallback="")=>value.ValueKind==JsonValueKind.Object&&value.TryGetProperty(key,out var found)&&found.ValueKind!=JsonValueKind.Null?found.ToString():fallback;
    private static JsonElement Json(string value)=>JsonSerializer.Deserialize<JsonElement>(value);
    private ApiClient Api(string url)=>new(url,Path.Combine(_queue.Root,"devices"),selfTest:_selfTest);
    private string Partition=>Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(_server))).ToLowerInvariant();
    private string ProjectPath(string id)=>Path.Combine(_queue.Root,"workspaces",Partition,Guid.Parse(id).ToString(),"package.json");
    private static void Save(string path,string value)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);var temporary=path+"."+Guid.NewGuid().ToString("N")+".tmp";
        try{using(var stream=new FileStream(temporary,FileMode.CreateNew,FileAccess.Write,FileShare.None)){var bytes=Encoding.UTF8.GetBytes(value);stream.Write(bytes);stream.Flush(true);}File.Move(temporary,path,true);}
        finally{if(File.Exists(temporary))File.Delete(temporary);}
    }
    private string[] SavedServers=>_servers.Append(_server).Append(_defaultServer).Where(v=>v.Length>0).Distinct().ToArray();
    private bool HasOfflineProjects(string server)
    {
        var partition=Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(server))).ToLowerInvariant();
        var folder=Path.Combine(_queue.Root,"workspaces",partition);
        return Directory.Exists(folder)&&Directory.EnumerateFiles(folder,"package.json",SearchOption.AllDirectories).Any();
    }
    private void SaveSettings()=>Save(Path.Combine(_queue.Root,"desktop-settings.json"),JsonSerializer.Serialize(new{server_url=_server,default_server_url=_defaultServer,project_id=_project,servers=SavedServers}));
    private void LoadPackages()
    {
        _packages.Clear();var directory=Path.Combine(_queue.Root,"workspaces",Partition);
        if(!Directory.Exists(directory))return;
        foreach(var path in Directory.EnumerateFiles(directory,"package.json",SearchOption.AllDirectories))
        {
            try
            {
                var value=Json(File.ReadAllText(path));
                var projectId=Text(value.GetProperty("project"),"id");
                _packages[projectId]=value;
                ReconcileLocalBatchesWithPackage(projectId,value);
            }
            catch(JsonException){ }
        }
    }
    private BatchRow Batch(string id)
    {
        var batch=_queue.FindBatch(id,_server)??throw new InvalidOperationException("该批次在本机不存在（若为服务器历史批次，请仅核对结果或新建本地扫描批次）。");
        if(batch.TemplateJson=="{}")throw new InvalidOperationException("请先读取所属项目的最新题卡配置。");
        return batch;
    }
    private void Notify(string message="")
    {
        if(message.Length>0)_message=message;
        Interlocked.Exchange(ref _lastThrottledNotifyAt, Environment.TickCount64);
        Changed?.Invoke();
    }
    private void NotifyThrottled(string message="")
    {
        if(message.Length>0)_message=message;
        var now = Environment.TickCount64;
        var prev = Interlocked.Read(ref _lastThrottledNotifyAt);
        if (now - prev < 350) return;
        if (Interlocked.CompareExchange(ref _lastThrottledNotifyAt, now, prev) == prev)
            Changed?.Invoke();
    }
    private int ActiveRecognitionConcurrency()
    {
        var target = ScanSettings.ResolveRecognitionTarget();
        return Capturing ? Math.Max(1, Math.Min(2, target / 2)) : target;
    }
    private void Freeze(BatchRow batch,string message){_queue.BatchStatus(batch.Id,"frozen",message);Notify(message);}
    private static bool IsAnonymousBatch(BatchRow batch)
    {
        if (string.IsNullOrWhiteSpace(batch.TemplateJson)) return false;
        try
        {
            using var doc = JsonDocument.Parse(batch.TemplateJson);
            return doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("statistics_sheet", out var ss)
                && ss.ValueKind == JsonValueKind.True;
        }
        catch { return false; }
    }

    private object State(JsonElement args)
    {
        var pendingBatches=_queue.Batches(_server,summaries:true,unfinished:true);
        var batches=_queue.Batches(_server,_project).ToArray();
        var pagesByBatch=new Dictionary<string,List<PageRow>>();
        List<PageRow> ReadPages(string id)
        {
            if(!pagesByBatch.TryGetValue(id,out var pages))pagesByBatch[id]=pages=_queue.Pages(id);
            return pages;
        }
        var selected=Text(args,"batch_id");
        var batch=batches.FirstOrDefault(b=>b.Id==selected);
        var selectedGroupId=Text(args,"group_id",batch?.GroupId??"");
        var counts=_queue.Counts(_server,_project);
        var offset=args.TryGetProperty("offset",out var start)?Math.Max(0,start.GetInt32()):0;
        var roomScope=Text(args,"page_scope")=="room";
        var visible=batch is null?[]:roomScope?batches.Where(b=>b.GroupId==batch.GroupId&&ScopeKey(b)==ScopeKey(batch)).OrderBy(b=>b.CreatedAt).ToArray():[batch];
        HashSet<string>? runFilterIds=null;
        if(roomScope&&args.TryGetProperty("run",out var run)&&run.ValueKind==JsonValueKind.Object)
        {
            var anchor=Text(run,"anchorId");
            var prior=run.TryGetProperty("previousIds",out var prevEl)&&prevEl.ValueKind==JsonValueKind.Array
                ?prevEl.EnumerateArray().Select(v=>v.GetString()??"").ToHashSet(StringComparer.Ordinal)
                :new HashSet<string>(StringComparer.Ordinal);
            visible=visible.Where(b=>b.Id==anchor||!prior.Contains(b.Id)).ToArray();
            var scopeSource=batch is not null?visible:(selectedGroupId.Length>0?batches.Where(b=>b.GroupId==selectedGroupId).ToArray():[]);
            runFilterIds=scopeSource.Where(b=>b.Id==anchor||!prior.Contains(b.Id)).Select(b=>b.Id).ToHashSet(StringComparer.Ordinal);
            if(anchor.Length>0)runFilterIds.Add(anchor);
        }
        var displayed=new List<(BatchRow Batch,PageRow Page,int Number)>();
        var total=0;var sheetOffset=0;
        foreach(var entry in visible)
        {
            var count=counts.GetValueOrDefault(entry.Id);
            var from=Math.Max(0,offset-total);var take=Math.Min(count.Total,offset+50-total)-from;
            if(take>0)displayed.AddRange(ReadPages(entry.Id).Skip(from).Take(take).Select(p=>(entry,p,sheetOffset+p.Sequence)));
            total+=count.Total;sheetOffset+=Math.Max(count.Front,count.Back);
        }
        var projects=_packages.Values.Select(p=>new{id=Text(p.GetProperty("project"),"id"),name=Text(p.GetProperty("project"),"name"),exam_status=Text(p.GetProperty("project"),"exam_status","in_progress"),downloaded_at=Text(p,"downloaded_at")}).ToArray();
        var catalogPath=Path.Combine(_queue.Root,"workspaces",Partition,"catalog.json");
        var catalogJson=File.Exists(catalogPath)?Json(File.ReadAllText(catalogPath)):Json("{\"projects\":[]}");
        var catalogProjectIds=new HashSet<string>();
        if(catalogJson.ValueKind==JsonValueKind.Object&&catalogJson.TryGetProperty("projects",out var catProjects)&&catProjects.ValueKind==JsonValueKind.Array)
            foreach(var cp in catProjects.EnumerateArray())catalogProjectIds.Add(Text(cp,"id"));
        var groupLookup=_packages.TryGetValue(_project,out var activePkg)&&activePkg.TryGetProperty("groups",out var pkgGroups)
            ?pkgGroups.EnumerateArray().ToDictionary(g=>Text(g,"id"))
            :new Dictionary<string,JsonElement>();
        var rosterByGroup=new Dictionary<string,Dictionary<string,OnlineWorkspace.RosterEntry>>();
        Dictionary<string,OnlineWorkspace.RosterEntry> RosterNames(string gid)
        {
            if(!rosterByGroup.TryGetValue(gid,out var entries))
                rosterByGroup[gid]=entries=OnlineWorkspace.ReadRoster(groupLookup.GetValueOrDefault(gid));
            return entries;
        }
        var localRecovery=OnlineWorkspace.BuildLocalRecovery(pendingBatches,_queue.PendingByBatch(),catalogProjectIds);
        RemoteGroupSnapshot? remoteSnapshot=selectedGroupId.Length>0&&_remoteGroups.TryGetValue(selectedGroupId,out var rg)?rg:null;
        JsonElement? activeGroupPkg=selectedGroupId.Length>0&&groupLookup.TryGetValue(selectedGroupId,out var agp)?agp:null;
        var deletedIds=new HashSet<string>(_deletedServerBatches.Keys);
        var activeSubjectId=activeGroupPkg is JsonElement agSubj?Text(agSubj,"subject_id"):"";
        var isGroupAnon=activeGroupPkg is JsonElement agAnonRoot&&agAnonRoot.TryGetProperty("template",out var tAnonRoot)&&tAnonRoot.TryGetProperty("statistics_sheet",out var ssRoot)&&ssRoot.ValueKind==JsonValueKind.True;
        var activePkgNullable=_packages.TryGetValue(_project,out var activePkgVal)?activePkgVal:(JsonElement?)null;
        var subjectIndex=selectedGroupId.Length>0
            ?OnlineWorkspace.BuildSubjectCandidateIndex(activeSubjectId,batches,ReadPages,activePkgNullable,_remoteGroups,deletedIds,selectedGroupId)
            :null;
        var groupLocalBatches=selectedGroupId.Length>0?batches.Where(b=>b.GroupId==selectedGroupId).ToArray():[];
        var mergedGroupBatches=selectedGroupId.Length>0
            ?OnlineWorkspace.BuildMergedGroupBatches(selectedGroupId,groupLocalBatches,remoteSnapshot,ReadPages,activeGroupPkg,deletedIds,subjectIndex,isGroupAnon)
            :Array.Empty<object>();
        var selectedScopeKey=Text(args,"scope_key");
        if(selectedScopeKey.Length==0&&selectedGroupId.Length>0&&batch is null&&selected.Length==0)selectedScopeKey=OnlineWorkspace.PoolScopeKey(selectedGroupId);
        else if(selectedScopeKey.Length==0&&batch is not null)selectedScopeKey=OnlineWorkspace.ScopeKeyForLocal(batch);
        else if(selectedScopeKey.Length==0&&selected.Length>0&&remoteSnapshot is not null&&remoteSnapshot.Batches.TryGetValue(selected,out var selRemote))selectedScopeKey=OnlineWorkspace.ScopeKeyForRemote(selRemote.Batch);
        IReadOnlyList<object> mergedPapers=Array.Empty<object>();
        NormalUploadPlan? normalPlan=null;
        if(selectedGroupId.Length>0&&selectedScopeKey.Length>0)
        {
            var groupRoster=RosterNames(selectedGroupId);
            var groupRosterMode=activeGroupPkg is JsonElement ag&&ag.ValueKind==JsonValueKind.Object?Text(ag,"roster_mode"):"";
            var isAnon=isGroupAnon;
            var groupFrozen=activeGroupPkg is JsonElement agFr&&agFr.TryGetProperty("frozen",out var fr)&&fr.ValueKind==JsonValueKind.True;
            var template=activeGroupPkg is JsonElement agT&&agT.TryGetProperty("template",out var tEl)?tEl:default;
            var activeTplId=template.ValueKind==JsonValueKind.Object?Text(template,"id"):"";
            var activeTplRev=template.ValueKind==JsonValueKind.Object&&template.TryGetProperty("revision",out var rev)?rev.GetInt32():0;
            var candidateLength=template.ValueKind==JsonValueKind.Object&&template.TryGetProperty("candidate_length",out var len)?len.GetInt32():0;
            var activeCfgHash=activeGroupPkg is JsonElement agH?Text(agH,"config_sha256"):"";
            mergedPapers=OnlineWorkspace.BuildMergedScopePapers(
                selectedGroupId,selectedScopeKey,groupLocalBatches,remoteSnapshot,ReadPages,_queue.Root,
                groupRoster,groupRosterMode,candidateLength,isAnon,groupFrozen,activeTplId,activeTplRev,activeCfgHash,deletedIds,runFilterIds,subjectIndex,template);
            normalPlan=OnlineWorkspace.EvaluateNormalUploadScope(
                selectedGroupId,selectedScopeKey,batches,ReadPages,remoteSnapshot,activeGroupPkg,activePkgNullable,_remoteGroups,deletedIds,existingCandidateIndex:subjectIndex);
        }
        var captureIssue=_captureIssue;
        var capacity = _captureCapacity;
        return new{device_preferences=new{driver=_driver,plugins=_prefs.Plugins.Select(p=>new{id=p.Id,name=Path.GetFileName(p.Path),available=File.Exists(p.Path)}),plugin_id=_prefs.PluginId,device=_prefs.Device,devices=_devices},review_edit=true,room_review=true,manual_room_upload=true,local_batch_groups=true,device_protocol=DevicePlugin.HostProtocol,scan_settings=CaptureSettingsView(),protocol=Protocol,capabilities=new{recognition_review=true,live_normal_upload=true,update_check=true,auto_pwa_update=true,online_workflow=true,paper_batch_actions=true,server_authoritative=true,normal_upload=true,statistics_grade_scope=true,statistics_unit_pool=true,resume_acquisition=true,duplex_order_at_start=true,exit_offline=true,storage_cleanup=true,factory_reset=true,profile_presets=true,mandatory_update=true,offline_capture=false,duplicate_overwrite=true,passwordless_review=true,pool_mode=true,graceful_stop=true,all_state_review=true,delete_rescan=true,fatal_error_auto_stop=true},client_update=SnapshotUpdateState(),web_update=new{available=WebUpdateAvailable,current_build=_loadedWebBuild,latest_build=_latestWebBuild,build_number=_latestWebBuildNumber},update_required=UpdateRequired,download_page_url=DownloadPageUrl(),server_url=_server,default_server_url=_defaultServer,storage_path=_queue.Root,servers=SavedServers,cached_servers=SavedServers.Where(HasOfflineProjects).ToArray(),session_open=_sessionOpen,online=_online,recovery_only=_recoveryOnly,revoked=_revoked,capturing=Capturing,stopping=Stopping,processing=Processing,processing_remaining=Volatile.Read(ref _processingCount),syncing=_uploadGate.CurrentCount==0,message=_message,project_id=_project,
            capture_issue=captureIssue is null?null:new{group_id=captureIssue.GroupId,scope_key=captureIssue.ScopeKey,message=captureIssue.Message},
            capture_capacity=new{pending_bytes=capacity?.PendingBytes,limit_bytes=CaptureCapacity.Limit,
                pause_reason=_captureCapacityError ?? capacity?.PauseReason(completingBack:false)},
            projects,catalog=catalogJson,
            package=_packages.TryGetValue(_project,out var package)?package:Json("null"),
            local_recovery=localRecovery,
            group_batches_merged=mergedGroupBatches,
            merged_papers=mergedPapers,
            normal_upload_summary=normalPlan is null?null:new{
                scope_key=normalPlan.ScopeKey,
                group_frozen=normalPlan.GroupFrozen,
                uploadable_sheets=normalPlan.UploadableSheets,
                uploadable_batches=normalPlan.UploadableBatches,
                upload_pages=normalPlan.Units.Sum(unit=>unit.PendingFaceCount),
                uploadable_batch_ids=normalPlan.Units.Select(unit=>unit.BatchId).ToArray(),
                remaining_pending_sheets=normalPlan.RemainingPendingSheets,
                confirmed_sheets=normalPlan.ConfirmedSheets,
                anomaly_sheets=normalPlan.AnomalySheets,
                skipped=normalPlan.Skipped,
            },
            group_sync_error=remoteSnapshot?.Error??"",
            batch_job=SnapshotBatchJob(),
            batches=batches.Select(b=>{
                var captured=counts.GetValueOrDefault(b.Id);
                var mode=b.RosterMode.Length>0?b.RosterMode:(groupLookup.TryGetValue(b.GroupId,out var g)?Text(g,"roster_mode"):"");
                return new{id=b.Id,name=b.Label,local_group_id=b.LocalGroupId,expected_count=b.ExpectedCount,subject_id=b.SubjectId,group_id=b.GroupId,statistics_grade_id=b.StatisticsGradeId,roster_mode=mode,room=b.Room,room_tags=JsonSerializer.Deserialize<JsonElement>(b.RoomTagsJson),status=b.Status,error=b.Error,capture_mode=b.CaptureMode,back_order=b.BackOrder,paper=b.Paper,sides=b.Sides,created_at=b.CreatedAt,
                    scanned_sheets=captured.Scanned,paired_sheets=Json(b.LocalPairsJson).GetArrayLength(),
                    total=captured.Total,front_count=captured.Front,back_count=captured.Back,pending=captured.Pending,blocked=captured.Blocked,uploaded=captured.Uploaded};
            }),
            room_pages=roomScope,page_total=total,pages=displayed.Select(v=>{
                var names=RosterNames(v.Batch.GroupId);
                var candidate=v.Page.RecognitionJson=="{}"?"":Text(Json(v.Page.RecognitionJson),"candidate_number");
                var mode=v.Batch.RosterMode.Length>0?v.Batch.RosterMode:(groupLookup.TryGetValue(v.Batch.GroupId,out var g)?Text(g,"roster_mode"):"");
                var stuName="";
                var matched=false;
                if(names.TryGetValue(candidate,out var entry)){matched=entry.InRoster;stuName=entry.Name;}
                return new{id=v.Page.CaptureId,batch_id=v.Batch.Id,batch_status=v.Batch.Status,batch_error=v.Batch.Error,roster_mode=mode,roster_matched=matched,in_roster=matched,student_name=stuName,created_at=v.Page.CreatedAt.Length>0?v.Page.CreatedAt:v.Batch.CreatedAt,sheet_number=v.Number,sequence=v.Page.Sequence,side=v.Page.Side,status=v.Page.Status,error=v.Page.Error,candidate,quality=v.Page.QualitySummary,recognized=v.Page.RecognitionJson!="{}",local_cut_available=File.Exists(Path.Combine(_queue.Root,"processed",v.Page.CaptureId,"cuts.zip"))};
            })};
    }

    private string ActiveProfile(BatchRow? batch = null)
    {
        if (batch is not null) return batch.StatisticsSheet ? "statistics" : "exam";
        if (_project.Length > 0 && _packages.TryGetValue(_project, out var pkg) &&
            pkg.TryGetProperty("project", out var proj) &&
            string.Equals(Text(proj, "category"), "statistics", StringComparison.OrdinalIgnoreCase))
            return "statistics";
        return "exam";
    }

    private ScanCaptureSettings EffectiveSettings(BatchRow? batch = null) =>
        ScanSettings.ResolveForProfile(ActiveProfile(batch));

    public bool UpdateRequired
    {
        get
        {
            lock (_updateLock)
                return !_selfTest && _online && _updateState.Status == "checked" && _updateState.Comparison == "update_available";
        }
    }

    private void RequireClientUpToDate()
    {
        if (!UpdateRequired) return;
        var latest = SnapshotUpdateState().LatestVersion;
        throw new InvalidOperationException(string.IsNullOrWhiteSpace(latest)
            ? "检测到扫描客户端新版本，必须更新至最新版本后才能继续使用。"
            : $"检测到扫描客户端新版本 v{latest}，必须更新至最新版本后才能继续使用。");
    }

    public string DownloadPageUrl()
    {
        if (_server.Length == 0) return "";
        try { return new Uri(new Uri(_server), "../../#/scanner").AbsoluteUri; }
        catch (UriFormatException) { return ""; }
    }

    private HashSet<string> ActiveCatalogProjectIds()
    {
        var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (_server.Length == 0) return ids;
        var catalogPath = Path.Combine(_queue.Root, "workspaces", Partition, "catalog.json");
        if (!File.Exists(catalogPath)) return ids;
        try
        {
            var catalogJson = Json(File.ReadAllText(catalogPath));
            if (catalogJson.ValueKind == JsonValueKind.Object &&
                catalogJson.TryGetProperty("projects", out var catProjects) &&
                catProjects.ValueKind == JsonValueKind.Array)
            {
                foreach (var cp in catProjects.EnumerateArray())
                {
                    var id = Text(cp, "id");
                    if (id.Length > 0) ids.Add(id);
                }
            }
        }
        catch (Exception) { }
        return ids;
    }

    private void PruneStaleCatalogWorkspaces(JsonElement catalog)
    {
        if (_server.Length == 0 || catalog.ValueKind != JsonValueKind.Object ||
            !catalog.TryGetProperty("projects", out var projectsEl) || projectsEl.ValueKind != JsonValueKind.Array)
            return;
        var activeIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var cp in projectsEl.EnumerateArray())
        {
            var id = Text(cp, "id");
            if (id.Length > 0) activeIds.Add(id);
        }
        var wsRoot = Path.Combine(_queue.Root, "workspaces", Partition);
        if (!Directory.Exists(wsRoot)) return;
        var pendingProjects = _queue.Batches(_server, summaries: true, unfinished: true)
            .Select(b => b.ProjectId)
            .Where(id => !string.IsNullOrEmpty(id))
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var dir in Directory.EnumerateDirectories(wsRoot))
        {
            var projectId = Path.GetFileName(dir);
            if (!Guid.TryParse(projectId, out _)) continue;
            if (activeIds.Contains(projectId) || pendingProjects.Contains(projectId)) continue;
            try
            {
                Directory.Delete(dir, recursive: true);
                _packages.TryRemove(projectId, out _);
                if (string.Equals(_project, projectId, StringComparison.OrdinalIgnoreCase))
                {
                    _project = "";
                    SaveSettings();
                }
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    private object CaptureSettingsView()
    {
        var memLoad = ScanCaptureSettings.GetMemoryLoadPercent();
        var recTarget = ScanSettings.ResolveRecognitionTarget(memLoad);
        _worker.SetConcurrency(recTarget);
        var profile = ActiveProfile();
        var effective = ScanSettings.ResolveForProfile(profile);
        var exam = ScanSettings.EffectiveExamPreset;
        var stats = ScanSettings.EffectiveStatisticsPreset;
        return new
        {
            active_profile = profile,
            dpi = effective.Dpi,
            color = effective.Color,
            jpeg_quality = effective.JpegQuality,
            exam_preset = new { dpi = exam.Dpi, color = exam.Color, jpeg_quality = exam.JpegQuality },
            statistics_preset = new { dpi = stats.Dpi, color = stats.Color, jpeg_quality = stats.JpegQuality },
            thread_mode = ScanSettings.ThreadMode,
            upload_threads = ScanSettings.UploadThreads,
            recognition_threads = ScanSettings.RecognitionThreads,
            direct_ros_upload = ScanSettings.DirectRosUpload,
            transfer_mode = ScanSettings.TransferMode,
            stop_on_fatal_error = ScanSettings.StopOnFatalError,
            effective_upload_threads = ScanSettings.ResolveUploadThreads(),
            effective_recognition_threads = recTarget,
            cpu_count = Environment.ProcessorCount,
            memory_load_pct = memLoad,
        };
    }

    private async Task<object> JpegEstimate(JsonElement args)
    {
        var quality = ScanCaptureSettings.CheckJpegQuality(args.GetProperty("quality").GetInt32());
        var batchId = Text(args, "batch_id");
        var selected = batchId.Length == 0 ? null : Batch(batchId);
        if (selected != null && selected.ProjectId != _project) throw new ArgumentException("批次不属于当前项目。");
        var paper = selected?.Paper ?? Text(args, "paper", "A4");
        if (paper is not ("A3" or "A4")) throw new ArgumentException("请选择 A3 或 A4 纸型。");
        var sample = _queue.LatestJpegSample(_server, _project, selected?.GroupId ?? Text(args, "group_id"),
            selected?.TemplateId ?? Text(args, "template_id"), batchId);
        var estimate = await _worker.EstimateUpload(sample, paper, quality, _lifetime.Token);
        if (estimate.GetProperty("quality").GetInt32() != quality) throw new InvalidDataException("识读引擎返回了不同的 JPEG 质量。");
        return new { size = estimate.GetProperty("size").GetInt64(), quality, source = sample is null ? "reference" : "scan", paper = sample?.Paper ?? paper };
    }

    public async Task<object?> Invoke(string method,JsonElement args)
    {
        if (method == "state") return State(args);
        var uploading = method is "upload" or "uploadNormal" or "sendForReview" or "overwriteDuplicates";
        Interlocked.Increment(ref _activeRequests);
        if (uploading) Interlocked.Increment(ref _activeUploadRequests);
        try { return await InvokeCore(method,args); }
        finally
        {
            if (uploading) Interlocked.Decrement(ref _activeUploadRequests);
            Interlocked.Decrement(ref _activeRequests);
        }
    }

    private async Task<object?> InvokeCore(string method,JsonElement args)
    {
        if(Processing && (method is "clearRoom" or "correctAnswer" or "retryPage" or "exclude" or "upload" or "sendForReview" or "downloadProject" or "checkDuplicateOverwrite" or "overwriteDuplicates" || method=="uploadNormal" && !AutomaticUpload(args)))
            throw new InvalidOperationException("后台正在识读已采集的页面，请等待识读完成。");
        switch(method)
        {
            case "scanSettings":
                var resetPresets = args.TryGetProperty("reset_presets", out var resetEl) && resetEl.ValueKind == JsonValueKind.True;
                var hasDpi = args.TryGetProperty("dpi", out var dpi);
                var hasQuality = args.TryGetProperty("jpeg_quality", out var jpegQuality);
                var hasColor = args.TryGetProperty("color", out _);
                var hasMode = args.TryGetProperty("thread_mode", out _);
                var hasUploadThreads = args.TryGetProperty("upload_threads", out var upThreadsEl);
                var hasRecThreads = args.TryGetProperty("recognition_threads", out var recThreadsEl);
                var hasDirectRos = args.TryGetProperty("direct_ros_upload", out var directRosEl);
                var hasTransferMode = args.TryGetProperty("transfer_mode", out _);
                var hasStopOnFatal = args.TryGetProperty("stop_on_fatal_error", out var stopOnFatalEl) &&
                                     stopOnFatalEl.ValueKind is JsonValueKind.True or JsonValueKind.False;
                var hasExamPreset = args.TryGetProperty("exam_preset", out var examPresetEl) && examPresetEl.ValueKind == JsonValueKind.Object;
                var hasStatsPreset = args.TryGetProperty("statistics_preset", out var statsPresetEl) && statsPresetEl.ValueKind == JsonValueKind.Object;
                if (resetPresets || hasDpi || hasQuality || hasColor || hasMode || hasUploadThreads || hasRecThreads || hasDirectRos || hasTransferMode || hasStopOnFatal || hasExamPreset || hasStatsPreset)
                {
                    if ((resetPresets || hasDpi || hasQuality || hasColor || hasTransferMode || hasExamPreset || hasStatsPreset) && (Capturing || Stopping))
                        throw new InvalidOperationException("请先停止采集");
                    var updated = resetPresets ? ScanSettings.ResetProfilePresets() : ScanSettings;
                    if (hasExamPreset)
                    {
                        var curExam = updated.EffectiveExamPreset;
                        updated = updated.WithProfilePreset("exam", new ScanProfilePreset(
                            examPresetEl.TryGetProperty("dpi", out var ed) ? ed.GetInt32() : curExam.Dpi,
                            Text(examPresetEl, "color", curExam.Color),
                            examPresetEl.TryGetProperty("jpeg_quality", out var eq) ? eq.GetInt32() : curExam.JpegQuality
                        ));
                    }
                    if (hasStatsPreset)
                    {
                        var curStats = updated.EffectiveStatisticsPreset;
                        updated = updated.WithProfilePreset("statistics", new ScanProfilePreset(
                            statsPresetEl.TryGetProperty("dpi", out var sd) ? sd.GetInt32() : curStats.Dpi,
                            Text(statsPresetEl, "color", curStats.Color),
                            statsPresetEl.TryGetProperty("jpeg_quality", out var sq) ? sq.GetInt32() : curStats.JpegQuality
                        ));
                    }
                    if (hasDpi || hasQuality || hasColor)
                    {
                        var targetProfile = Text(args, "profile", ActiveProfile());
                        var basePreset = updated.PresetFor(targetProfile);
                        var nextPreset = new ScanProfilePreset(
                            hasDpi ? dpi.GetInt32() : basePreset.Dpi,
                            hasColor ? Text(args, "color", basePreset.Color) : basePreset.Color,
                            hasQuality ? jpegQuality.GetInt32() : basePreset.JpegQuality
                        );
                        updated = updated.WithProfilePreset(targetProfile, nextPreset);
                    }
                    updated = (updated with
                    {
                        ThreadMode = hasMode ? Text(args, "thread_mode", updated.ThreadMode) : updated.ThreadMode,
                        UploadThreads = hasUploadThreads ? upThreadsEl.GetInt32() : updated.UploadThreads,
                        RecognitionThreads = hasRecThreads ? recThreadsEl.GetInt32() : updated.RecognitionThreads,
                        DirectRosUpload = hasDirectRos ? directRosEl.ValueKind == JsonValueKind.True : updated.DirectRosUpload,
                        TransferMode = hasTransferMode ? Text(args, "transfer_mode", updated.TransferMode) : updated.TransferMode,
                        StopOnFatalError = hasStopOnFatal ? stopOnFatalEl.ValueKind == JsonValueKind.True : updated.StopOnFatalError,
                    }).Validate();
                    Save(Path.Combine(_queue.Root, "scan-capture-settings.json"), JsonSerializer.Serialize(updated));
                    ScanSettings = updated;
                    if (hasStopOnFatal) _captureStopOnFatalError = updated.StopOnFatalError;
                    _worker.SetConcurrency(ActiveRecognitionConcurrency());
                    Notify();
                }
                return CaptureSettingsView();
            case "jpegEstimate": return await JpegEstimate(args);
            case "clearRoom":
                if(Capturing||_tickRunning||_uploadGate.CurrentCount==0)throw new InvalidOperationException("请先停止进纸，并等待上传完成。");
                var clearScope=Batch(Text(args,"batch_id"));
                var oldSheets=RoomSheets(clearScope);
                var oldIds=oldSheets.Select(b=>b.Id).OrderBy(id=>id).ToArray();
                var oldPages=oldSheets.SelectMany(b=>_queue.Pages(b.Id)).ToArray();
                var clearSignature=Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(string.Join(",",oldIds)+"|"+string.Join(",",oldPages.Select(p=>p.CaptureId+":"+p.Status).OrderBy(id=>id)))));
                if(!args.TryGetProperty("confirm",out var confirmedClear)||confirmedClear.ValueKind!=JsonValueKind.True)
                    return new{pages=oldPages.Length,pending=oldPages.Count(p=>p.Status is not ("uploaded" or "excluded")),signature=clearSignature};
                if(Text(args,"signature")!=clearSignature)throw new InvalidOperationException("扫描记录已变化，请重新确认清理范围。");
                var filesRemoved=_queue.ClearLocalSheets(oldSheets);
                Notify(filesRemoved?"本地旧扫描记录及图片已清理，可以开始新扫描。":"本地扫描记录已清理，部分占用文件将在下次清理时重试。");
                return new{cleared=true,files_removed=filesRemoved};

            case "setDefaultServer":
                using(var savedServer=new ApiClient(Text(args,"server_url")))
                {
                    _defaultServer=savedServer.ServerUrl;
                    SaveSettings();
                }
                return State(args);
            case "enterOffline":
                if(Text(args,"server_url").Length>0&&Text(args,"server_url")!=_server)
                {
                    if(Capturing||Processing||_tickRunning||_uploadGate.CurrentCount==0)throw new InvalidOperationException("请等待当前扫描和上传结束后再切换服务器。");
                    using var offlineServer=new ApiClient(Text(args,"server_url"));
                    _ = CancelUpdateTask();
                    ResetOnlineSessionState(resetRecovery:false);
                    _server=offlineServer.ServerUrl;_online=false;_api?.Dispose();_api=null;_diagnostics.Select(_server);LoadPackages();SaveSettings();
                }
                if(!_selfTest)
                {
                    var pendingBatches=_queue.Batches(_server,summaries:true).Where(b=>b.Status!="paired"&&_queue.Pages(b.Id).Any(p=>p.Status!="excluded")).ToArray();
                    if(pendingBatches.Length==0)throw new InvalidOperationException("请连接服务器后直接打开考试项目；当前本机无待上传的历史记录。");
                    _recoveryOnly=true;_sessionOpen=true;ResumeRecognition();return State(args);
                }
                if(_packages.IsEmpty)throw new InvalidOperationException("请先连接服务器并下载项目。");
                _sessionOpen=true;ResumeRecognition();return State(args);
            case "enterRecovery":
                if(Text(args,"server_url").Length>0&&Text(args,"server_url")!=_server)
                {
                    if(Capturing||Processing||_tickRunning||_uploadGate.CurrentCount==0)throw new InvalidOperationException("请等待当前扫描和上传结束后再切换服务器。");
                    using var recServer=new ApiClient(Text(args,"server_url"));
                    _ = CancelUpdateTask();
                    ResetOnlineSessionState(resetRecovery:false);
                    _server=recServer.ServerUrl;_online=false;_api?.Dispose();_api=null;_diagnostics.Select(_server);LoadPackages();SaveSettings();
                }
                _recoveryOnly=true;_sessionOpen=true;ResumeRecognition();return State(args);
            case "exitOffline":
                if(Capturing||Processing||_tickRunning||_uploadGate.CurrentCount==0)
                    throw new InvalidOperationException("正在采集、识读或上传，请完成后再退出离线模式。");
                var wantReconnect = args.TryGetProperty("reconnect", out var reconEl) && reconEl.ValueKind == JsonValueKind.True;
                if (wantReconnect && _server.Length > 0)
                {
                    var connectArgs = JsonSerializer.SerializeToElement(new { server_url = _server });
                    return await InvokeCore("connect", connectArgs);
                }
                _ = CancelUpdateTask();
                ResetOnlineSessionState(resetRecovery: true);
                _api?.Dispose(); _api = null;
                _online = false; _revoked = false; _recoveryOnly = false; _sessionOpen = false; _project = "";
                Notify("已退出离线模式，请重新连接服务器。");
                return State(args);
            case "storageSummary":
                var activeIds = ActiveCatalogProjectIds();
                var summary = _queue.InspectStorage(_server, _server.Length > 0 ? Partition : "", activeIds, _project);
                return new
                {
                    total_bytes = summary.TotalBytes,
                    reclaimable_bytes = summary.ReclaimableBytes,
                    completed_batches = summary.CompletedBatchCount,
                    completed_pages = summary.CompletedPageCount,
                    orphan_folders = summary.OrphanFolderCount,
                    stale_workspaces = summary.StaleWorkspaceCount,
                    protected_pending_pages = summary.ProtectedPendingPages,
                    protected_unconfirmed_pages = summary.ProtectedUnconfirmedPages,
                };
            case "cleanupStaleData":
                if (Capturing || Processing || _tickRunning || _uploadGate.CurrentCount == 0 || _batchJobTask is { IsCompleted: false })
                    throw new InvalidOperationException("正在采集、识读或上传，请完成后再清理本机旧数据。");
                var cleanupIds = ActiveCatalogProjectIds();
                var cleaned = _queue.CleanupStaleData(_server, _server.Length > 0 ? Partition : "", cleanupIds, _project);
                _remoteGroups.Clear();
                _deletedServerBatches.Clear();
                if (_server.Length > 0) LoadPackages();
                Notify(cleaned.AllFilesRemoved
                    ? $"已安全清理 {cleaned.RemovedBatches} 个已完成批次、{cleaned.RemovedWorkspaces} 个过期项目缓存，待上传队列完整保留。"
                    : "已清理记录，部分被占用文件将在下次启动时自动删除。");
                return new
                {
                    freed_bytes = cleaned.FreedBytes,
                    removed_batches = cleaned.RemovedBatches,
                    removed_orphan_folders = cleaned.RemovedOrphanFolders,
                    removed_workspaces = cleaned.RemovedWorkspaces,
                    all_files_removed = cleaned.AllFilesRemoved,
                    clear_browser_cache = true,
                };
            case "factoryReset":
                if (Capturing || Processing || _tickRunning || _uploadGate.CurrentCount == 0 || _batchJobTask is { IsCompleted: false })
                    throw new InvalidOperationException("正在采集、识读或上传，请完成后再执行完全重置。");
                if (!args.TryGetProperty("confirm", out var confirmReset) || confirmReset.ValueKind != JsonValueKind.True)
                    throw new InvalidOperationException("请先确认完全重置操作。");
                var keepAuth = args.TryGetProperty("keep_device_auth", out var keepAuthEl) && keepAuthEl.ValueKind == JsonValueKind.True;
                _ = CancelUpdateTask();
                ResetOnlineSessionState(resetRecovery: true);
                _api?.Dispose(); _api = null;
                var resetFilesRemoved = _queue.FactoryResetAllData(keepAuth);
                _server = ""; _defaultServer = ""; _project = ""; _message = "";
                _servers.Clear();
                _packages.Clear();
                _remoteGroups.Clear();
                _deletedServerBatches.Clear();
                _devices = [];
                _driver = "Twain";
                _prefs = new("Twain", null, [], null);
                ScanSettings = new ScanCaptureSettings().Validate();
                _worker.SetConcurrency(ScanSettings.ResolveRecognitionTarget());
                _online = false; _revoked = false; _recoveryOnly = false; _sessionOpen = false;
                lock (_updateLock) { _updateState = ClientUpdate.Initial(_clientVariant, _clientVersion); }
                var resetWarning = resetFilesRemoved
                    ? ""
                    : "核心队列与配置已重置，但部分本地文件因系统占用未能立即删除；请关闭占用后重启扫描端或核查本地目录。";
                Notify(resetFilesRemoved
                    ? (keepAuth ? "已完成客户端重置（已保留本机设备授权），请重新选择服务器连接。" : "已完成客户端完全重置，请重新连接并配对服务器。")
                    : resetWarning);
                return new { reset = true, all_files_removed = resetFilesRemoved, warning = resetWarning, clear_browser_cache = true };
            case "openDownloadPage":
                var targetUrl = DownloadPageUrl();
                if (targetUrl.Length == 0) throw new InvalidOperationException("当前尚未连接服务器，请先配置服务器地址。");
                return new { external_url = targetUrl };
            case "connect":
                if(_connecting)throw new InvalidOperationException("正在连接服务器，请稍后重试。");
                _connecting=true;
                try
                {
                if(Capturing||Processing||_tickRunning||_uploadGate.CurrentCount==0)throw new InvalidOperationException("正在采集、识读或同步，请完成后再切换连接。");
                using(var validate=new ApiClient(Text(args,"server_url")))
                {
                if(_server.Length>0&&!_servers.Contains(_server))_servers.Add(_server);
                _ = CancelUpdateTask();
                ResetOnlineSessionState(resetRecovery:true);
                _api?.Dispose();_api=Api(validate.ServerUrl);_server=validate.ServerUrl;_online=false;_revoked=false;_diagnostics.Select(_server);LoadPackages();SaveSettings();
                }
                using(var timeout=CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token))
                {
                    var pairingCode = Text(args, "pairing_code");
                    var username = Text(args, "username");
                    // Registration may wait for the five-minute browser verification handoff.
                    timeout.CancelAfter(TimeSpan.FromSeconds(pairingCode.Length > 0 || username.Length > 0 ? 360 : 20));
                    try
                    {
                        if(pairingCode.Length>0)await _api.Pair(pairingCode,timeout.Token);
                        else if(username.Length>0)await _api.Login(username,Text(args,"password"),timeout.Token,_queue.Batches(_server,summaries:true).Where(b=>b.Status!="paired").Select(b=>b.Id));
                        else await _api.ConnectDevice(timeout.Token);
                        _diagnostics.Select(_server,_api.RegisteredDeviceId);
                        var catalog=await _api.Get("scanner/catalog",timeout.Token);Save(Path.Combine(_queue.Root,"workspaces",Partition,"catalog.json"),catalog.GetRawText());
                        PruneStaleCatalogWorkspaces(catalog);
                    }
                    catch(Exception error)when(error is not OutOfMemoryException)
                    {
                        _diagnostics.Record(_diagnostics.ScopeFor(_server),"connection_failed","warning",reason:ScannerDiagnostics.NetworkFailure(error,"offline"));
                        throw;
                    }
                }
                if(_defaultServer.Length==0||args.TryGetProperty("set_default",out var defaultServer)&&defaultServer.ValueKind==JsonValueKind.True)_defaultServer=_server;
                SaveSettings();
                _online=true;_diagnostics.SetOnline(_server,_api.RegisteredDeviceId);_sessionOpen=true;_recoveryOnly=false;_lastOnlineProbeAt=Environment.TickCount64;_loadedWebBuild="";_latestWebBuild="";_latestWebBuildNumber="";ResumeRecognition();TriggerUpdateCheck();TriggerWebBuildCheck();Notify("设备已连接，请直接选择考试项目。");return new{page_url=PageUrl()};
                }
                finally{_connecting=false;}
            case "refreshCatalog":
                if(!_online||_api is null||_revoked)throw new InvalidOperationException("请先连接服务器。");
                try
                {
                    var refreshed=await _api.Get("scanner/catalog",_lifetime.Token);
                    Save(Path.Combine(_queue.Root,"workspaces",Partition,"catalog.json"),refreshed.GetRawText());
                    PruneStaleCatalogWorkspaces(refreshed);
                    _lastOnlineProbeAt=Environment.TickCount64;
                    Notify("项目目录已更新。");return State(args);
                }
                catch(ApiException error)when(error.StatusCode==403){_revoked=true;_online=false;_captureCancel?.Cancel();throw new InvalidOperationException("设备授权已停用，请先核查设备授权。");}
                catch(Exception error)when(error is not (OutOfMemoryException or InvalidOperationException)){_online=false;throw new InvalidOperationException("刷新项目目录失败，当前已转为断网保护。",error);}
            case "downloadProject":
            case "openProject":
                if(Capturing)throw new InvalidOperationException("请先停止扫描再切换项目。");
                if(!_recoveryOnly)RequireClientUpToDate();
                var targetProjectId=Guid.Parse(Text(args,"project_id")).ToString();
                if(_recoveryOnly&&!_selfTest)
                {
                    if(!_packages.ContainsKey(targetProjectId))throw new InvalidOperationException("当前处于离线待传恢复视图，无法打开未在本地的服务器项目。");
                    Interlocked.Increment(ref _projectEpoch);_remoteGroups.Clear();_project=targetProjectId;SaveSettings();return State(args);
                }
                if(!_online||_api is null||_revoked)
                {
                    if(_revoked)throw new InvalidOperationException("设备授权已失效，请核查授权。");
                    if(_selfTest && method=="openProject" && _packages.ContainsKey(targetProjectId))
                    {
                        Interlocked.Increment(ref _projectEpoch);_remoteGroups.Clear();_project=targetProjectId;SaveSettings();
                        return State(args);
                    }
                    throw new InvalidOperationException("当前已离线，请连接服务器后再打开项目。");
                }
                Interlocked.Increment(ref _projectEpoch);
                _remoteGroups.Clear();
                var openedPackage=await FetchProjectPackageAsync(targetProjectId);
                if(openedPackage is null)return State(args);
                _project=targetProjectId;SaveSettings();
                var initialGroup=Text(args,"group_id");
                var initialScope=Text(args,"scope_key");
                if(initialGroup.Length>0)await SyncGroupAsync(initialGroup,force:true,targetScopeKey:initialScope.Length>0?initialScope:null);
                Notify("已读取服务器最新项目配置。");return State(args);
            case "syncGroup":
                RequireClientUpToDate();
                var syncGroupId=Text(args,"group_id");
                if(syncGroupId.Length==0)throw new ArgumentException("请指定题卡组编号。");
                var forceSync=args.TryGetProperty("force",out var forceEl)&&forceEl.ValueKind==JsonValueKind.True;
                var reqScopeKey=Text(args,"scope_key");
                if(reqScopeKey.Length==0)
                {
                    var reqBatchId=Text(args,"batch_id");
                    if(reqBatchId.Length>0)
                    {
                        var localScope=_queue.FindBatch(reqBatchId,_server);
                        if(localScope is not null)reqScopeKey=OnlineWorkspace.ScopeKeyForLocal(localScope);
                        else if(_remoteGroups.TryGetValue(syncGroupId,out var rgSnap)&&rgSnap.Batches.TryGetValue(reqBatchId,out var rbd))
                            reqScopeKey=OnlineWorkspace.ScopeKeyForRemote(rbd.Batch);
                    }
                }
                await SyncGroupAsync(syncGroupId,forceSync,reqScopeKey.Length>0?reqScopeKey:null);
                return State(args);
            case "createBatch":
                RequireClientUpToDate();
                if(_revoked)throw new InvalidOperationException("设备授权已失效，请重新连接并核查授权。");
                var targetGroupId=Text(args,"group_id");
                await EnsureGroupWritableOnlineAsync(targetGroupId);
                if(!_packages.TryGetValue(_project,out var project))throw new InvalidOperationException("请先打开考试项目。");
                var selected=project.GetProperty("groups").EnumerateArray().First(g=>Text(g,"id")==targetGroupId);
                if(selected.GetProperty("frozen").GetBoolean())throw new InvalidOperationException("该题卡组已发布，请刷新项目并核查。");
                var template=selected.GetProperty("template");var sides=template.GetProperty("sides").GetInt32();
                var mode=sides==2?Text(args,"capture_mode","duplex"):"separate";var order=mode=="duplex"?"same":Text(args,"back_order","same");
                if(mode is not ("duplex" or "separate")||order is not ("same" or "reverse"))throw new InvalidOperationException("扫描模式无效。");
                var requestedLocalGroup=Text(args,"local_group_id").Trim();
                var statisticsGradeId=Text(args,"statistics_grade_id");
                var gradedStatistics=selected.TryGetProperty("statistics_mode",out var statisticsMode)&&statisticsMode.ValueKind==JsonValueKind.True;
                string[] allowedGrades=gradedStatistics&&selected.TryGetProperty("grade_ids",out var gradeIds)&&gradeIds.ValueKind==JsonValueKind.Array
                    ? gradeIds.EnumerateArray().Select(id=>id.GetString()??"").Where(id=>id.Length>0).ToArray() : [];
                var existingScope=requestedLocalGroup.Length>0&&requestedLocalGroup!="new"
                    ? _queue.Batches(_server,group:targetGroupId,summaries:true).Where(b=>b.LocalGroupId==requestedLocalGroup).ToArray()
                    : [];
                if(statisticsGradeId.Length==0&&allowedGrades.Length==1&&existingScope.Length==0)
                    statisticsGradeId=allowedGrades[0];
                if(statisticsGradeId.Length>0&&!allowedGrades.Contains(statisticsGradeId))
                    throw new InvalidOperationException("请选择此统计题卡的适用年级。");
                if(existingScope.Any(b=>b.StatisticsGradeId!=statisticsGradeId))
                    throw new InvalidOperationException("所选年级与原批次不一致，请新建扫描批次。");
                var expectedCount=args.TryGetProperty("expected_count",out var expectedElement)&&expectedElement.ValueKind==JsonValueKind.Number?expectedElement.GetInt32():0;
                if(expectedCount<0||expectedCount>10000)throw new InvalidOperationException("预计张数应为 0 至 10000 的整数。");
                var tagIds=args.TryGetProperty("room_tag_ids",out var requestedTags)?requestedTags.EnumerateArray().Select(t=>t.GetString()??"").ToArray():[];
                var isLocalGroup=requestedLocalGroup.Length>0||(args.TryGetProperty("local_batch",out var localFlag)&&localFlag.ValueKind==JsonValueKind.True);
                var localGroupId=isLocalGroup?(requestedLocalGroup=="new"||requestedLocalGroup.Length==0?Guid.NewGuid().ToString():requestedLocalGroup):"";
                var created=new BatchRow{Id=Guid.NewGuid().ToString(),ServerUrl=_server,GroupId=Text(selected,"id"),StatisticsGradeId=statisticsGradeId,Label=Text(args,"name","扫描批次"),LocalGroupId=localGroupId,ExpectedCount=expectedCount,Room=isLocalGroup?"":Text(args,"room"),Paper=Text(template,"paper"),Sides=sides,CaptureMode=mode,BackOrder=order,TemplateId=Text(template,"id"),TemplateRevision=template.GetProperty("revision").GetInt32()};
                if(mode=="duplex"&&template.TryGetProperty("layout_version",out var version)&&version.GetInt32()>=3)
                {
                    created.DuplexFirstSide=Text(args,"first_side");
                    if(created.DuplexFirstSide is not ("front" or "back"))throw new InvalidOperationException("请先校准并选择扫描仪正面或背面先出图。");
                }
                var tags=isLocalGroup?Array.Empty<JsonElement>():(project.TryGetProperty("room_tags",out var availableTags)?availableTags.EnumerateArray().Where(t=>tagIds.Contains(Text(t,"id"))).ToArray():[]);
                if(!isLocalGroup&&(tagIds.Distinct().Count()!=tagIds.Length||tags.Length!=tagIds.Length))throw new InvalidOperationException("考场标签不在项目配置中，请刷新项目。");
                var gradeId=Text(selected,"grade_id");
                if(!isLocalGroup&&gradeId.Length>0&&tags.Length>0&&(tags.Length!=1||Text(tags[0],"group_id")!=created.GroupId||Text(tags[0],"grade_id")!=gradeId||tags[0].TryGetProperty("archived",out var stopped)&&stopped.GetBoolean()))
                    throw new InvalidOperationException("请选择当前题卡组年级下的一个有效考场，并刷新项目配置。");
                created.RoomTagsJson=JsonSerializer.Serialize(tags);
                Bind(created,_project,selected);_queue.AddBatch(created);_queue.SaveDesktopBatch(created);
                return new{id=created.Id,local_group_id=created.LocalGroupId,statistics_grade_id=created.StatisticsGradeId};
            case "updateLocalBatch":
                if(Capturing)throw new InvalidOperationException("请先停止采集再修改本地批次信息。");
                var editScope=Batch(Text(args,"batch_id"));
                var nextLabel=Text(args,"name",editScope.Label).Trim();
                if(nextLabel.Length==0||nextLabel.Length>100)throw new InvalidOperationException("批次名称需 1 至 100 字。");
                var nextExpected=args.TryGetProperty("expected_count",out var nextExpEl)&&nextExpEl.ValueKind==JsonValueKind.Number?nextExpEl.GetInt32():0;
                if(nextExpected<0||nextExpected>10000)throw new InvalidOperationException("预计张数应为 0 至 10000 的整数。");
                _queue.UpdateLocalGroupMetadata(RoomSheets(editScope),nextLabel,nextExpected);
                Notify("本地批次分组已更新（仅保存在本机）。");
                return State(args);
            case "resetDeviceHost":
                if(Capturing||Stopping)throw new InvalidOperationException("请先等待当前扫描完全停止后再重置驱动连接。");
                await _deviceHost.ResetAsync();
                _captureIssue=null;
                Notify("已重置扫描驱动连接。");
                return new{reset=true};
            case "choosePlugin":
                if(Capturing||Stopping)throw new InvalidOperationException("请先停止采集");
                var picker=new FileDialog{Filter="扫描设备插件|*.exe"};
                if(picker.ShowDialog()!=true)return null;
                var plugin=_prefs.Plugins.Find(p=>string.Equals(p.Path,picker.FileName,StringComparison.OrdinalIgnoreCase));
                if(plugin==null){
                    plugin=new Plugin(Guid.NewGuid().ToString("N"),picker.FileName);
                    _prefs.Plugins.Add(plugin);
                }
                Switch("external",plugin.Id);
                return new{name=Path.GetFileName(plugin.Path)};
            case "selectDriver":
                if(Capturing||Stopping)throw new InvalidOperationException("请先停止采集");
                var nextDriver=Text(args,"driver");
                var key=Text(args,"plugin_id",nextDriver==_driver?_prefs.PluginId??"":"");
                Switch(nextDriver,key.Length==0?null:key);
                return true;
            case "forgetPlugin":
                if(Capturing||Stopping)throw new InvalidOperationException("请先停止采集");
                _prefs.Plugins.RemoveAll(p=>p.Id==_prefs.PluginId);
                Switch("Twain",null);
                return true;
            case "selectDevice":
                if(Capturing||Stopping)throw new InvalidOperationException("请先停止采集");
                var choice=_devices.FirstOrDefault(d=>Text(d,"id")==Text(args,"id"));
                if(choice.ValueKind!=JsonValueKind.Object)throw new ArgumentException("请选择已发现的扫描仪");
                _prefs=_prefs with {Device=choice};PersistDevices();
                return true;
            case "devices":
                if(Capturing||Stopping)throw new InvalidOperationException("请先停止采集");
                Switch(Text(args,"driver",_driver),_prefs.PluginId);
                var executable=Executable();
                _devices=[];
                using(var timeout=CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token)){
                    timeout.CancelAfter(TimeSpan.FromSeconds(60));
                    if (executable is null)
                    {
                        _devices = await _deviceHost.DiscoverAsync(_driver, timeout.Token);
                    }
                    else
                    {
                        await DevicePlugin.Run(executable,new{protocol=DevicePlugin.Protocol,command="devices",driver=_driver},msg=>{
                            _devices=msg.GetProperty("devices").EnumerateArray().Select(d=>d.Clone()).ToArray();return Task.CompletedTask;
                        },timeout.Token);
                    }
                }
                var savedId=_prefs.Device is JsonElement old ? Text(old,"id") : "";
                var match=_devices.FirstOrDefault(d=>Text(d,"id")==savedId);
                _prefs=_prefs with {Device=match.ValueKind==JsonValueKind.Object?match:_devices.Length==1?_devices[0]:null};
                PersistDevices();
                return _devices;
            case "start":
                RequireClientUpToDate();
                if(Stopping)throw new InvalidOperationException("正在等待扫描仪停止，请待输稿器完全停纸后再开始扫描。");
                if(Capturing)throw new InvalidOperationException("扫描正在进行。");
                if(!_selfTest && (!_online||_recoveryOnly||_revoked||_api?.LoggedIn!=true))
                    throw new InvalidOperationException("当前已离线，已停止新的扫描。请连接服务器后再开始扫描。");
                var startBatchId=Text(args,"batch_id");
                var startGroupId=Text(args,"group_id");
                BatchRow scanBatch;
                if(startBatchId.Length>0 && _queue.FindBatch(startBatchId,_server) is { } foundStart)
                {
                    scanBatch = foundStart;
                }
                else if(startGroupId.Length>0)
                {
                    scanBatch = EnsurePoolCaptureAnchor(startGroupId, Text(args,"first_side","front"), Text(args,"statistics_grade_id"));
                }
                else
                {
                    scanBatch = Batch(startBatchId);
                }
                var opensFreshUnit=CheckCapture(scanBatch,resumeInScope:true);
                if(scanBatch.CaptureMode=="duplex")
                    DuplexOrder.BindCapture(scanBatch,Text(args,"first_side"),opensFreshUnit||_queue.Pages(scanBatch.Id).Count==0);
                var deviceId=Text(args,"device_id");
                if(!_devices.Any(d=>Text(d,"id")==deviceId))
                {
                    _diagnostics.Record(_diagnostics.ScopeFor(scanBatch.ServerUrl),"capture_failed","warning",pages:0,reason:"device_not_selected");
                    throw new InvalidOperationException("请先发现并选择扫描仪。");
                }
                await EnsureGroupWritableOnlineAsync(scanBatch.GroupId,scanBatch,opensFreshUnit);
                if(Capturing||Stopping)throw new InvalidOperationException("扫描正在进行或停止中。");
                var side=scanBatch.CaptureMode=="duplex"?"auto":Text(args,"side","front");
                EnsureCaptureCapacity(side);
                var stopOnFatalArg = args.TryGetProperty("stop_on_fatal_error", out var startStopEl) &&
                                     startStopEl.ValueKind is JsonValueKind.True or JsonValueKind.False
                    ? startStopEl.ValueKind == JsonValueKind.True
                    : ScanSettings.StopOnFatalError;
                if (stopOnFatalArg != ScanSettings.StopOnFatalError)
                {
                    ScanSettings = (ScanSettings with { StopOnFatalError = stopOnFatalArg }).Validate();
                    Save(Path.Combine(_queue.Root, "scan-capture-settings.json"), JsonSerializer.Serialize(ScanSettings));
                }
                _captureStopOnFatalError = stopOnFatalArg;
                var scanCancel=CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
                _captureStopping=false;
                _captureCancel=scanCancel;
                var effectiveCapture = EffectiveSettings(scanBatch);
                var startExe = Executable();
                _worker.SetConcurrency(ActiveRecognitionConcurrency());
                _capture = CaptureFromHostAsync(scanBatch,_driver,deviceId,effectiveCapture,side,startExe,resumeInScope:true);
                Notify("正在启动扫描仪…");
                return new{started=true,batch_id=scanBatch.Id,scope_key=OnlineWorkspace.PoolScopeKey(scanBatch.GroupId)};
            case "stop":
                var stopping = Capturing ? _capture : null;
                if (stopping is not null)
                {
                    _captureStopping = true;
                    Notify("正在向扫描仪发送停止指令，请等待输稿器停纸…");
                    _captureCancel?.Cancel();
                    string? captureError;
                    try { captureError = await stopping.WaitAsync(TimeSpan.FromSeconds(25)); }
                    catch (TimeoutException)
                    {
                        _ = _deviceHost.ResetAsync();
                        throw new IOException("扫描仪未在预期时间内确认停止。如机器仍在走纸，请按扫描仪上的暂停/停止键。");
                    }
                    if (captureError is not null) throw new IOException(captureError);
                }
                else
                {
                    _captureCancel?.Cancel();
                }
                return new { stopped = true };
            case "import":
                RequireClientUpToDate();
                if(Capturing||Stopping)throw new InvalidOperationException("请先停止扫描。");
                if(!_selfTest && (!_online||_recoveryOnly||_revoked||_api?.LoggedIn!=true))
                    throw new InvalidOperationException("当前已离线，请连接服务器后再导入图像。");
                var impBatchId=Text(args,"batch_id");
                var impGroupId=Text(args,"group_id");
                var importBatch = impBatchId.Length>0 && _queue.FindBatch(impBatchId,_server) is { } foundImp
                    ? foundImp
                    : impGroupId.Length>0
                        ? EnsurePoolCaptureAnchor(impGroupId, Text(args,"first_side","front"), Text(args,"statistics_grade_id"))
                        : Batch(impBatchId);
                var impOpensFresh = CheckCapture(importBatch, resumeInScope: true);
                if(importBatch.CaptureMode=="duplex")
                    DuplexOrder.BindCapture(importBatch, Text(args,"first_side","front"), impOpensFresh||_queue.Pages(importBatch.Id).Count==0);
                await EnsureGroupWritableOnlineAsync(importBatch.GroupId,importBatch,impOpensFresh);
                if(Capturing||Stopping)throw new InvalidOperationException("请先停止扫描。");
                var importSide=importBatch.CaptureMode=="duplex"?"auto":Text(args,"side","front");
                EnsureCaptureCapacity(importSide);
                var dialog=new FileDialog{Multiselect=true,Filter="扫描图像|*.png;*.jpg;*.jpeg;*.tif;*.tiff;*.bmp"};if(dialog.ShowDialog()!=true)return null;
                var files=dialog.FileNames.OrderBy(p=>p,StringComparer.OrdinalIgnoreCase).ToArray();
                _captureStopping=false;
                _captureCancel=CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
                _capture=Capture(importBatch,async receive=>
                {
                    foreach(var path in files)
                    {
                        using var image=Image.FromFile(path);var frame=image.FrameDimensionsList.Contains(FrameDimension.Page.Guid)?new FrameDimension(FrameDimension.Page.Guid):new FrameDimension(image.FrameDimensionsList[0]);
                        for(var i=0;i<image.GetFrameCount(frame);i++){_captureCancel.Token.ThrowIfCancellationRequested();image.SelectActiveFrame(frame,i);await receive(image);}
                    }
                },importSide,resumeInScope:true);return new{started=true,batch_id=importBatch.Id,scope_key=OnlineWorkspace.PoolScopeKey(importBatch.GroupId)};
            case "pair":var pairBatch=Batch(Text(args,"batch_id"));if(Capturing)throw new InvalidOperationException("请先停止采集再确认批次。");_queue.PairLocally(pairBatch);Notify("本地配页完成，等待上传。");return new{paired=true};
            case "correctAnswer":return CorrectAnswer(args);
            case "reviewRecognition":return await ReviewRecognition(args);
            case "checkDuplicateOverwrite":return await CheckDuplicateOverwriteAsync(args);
            case "overwriteDuplicates":return await ExecuteDuplicateOverwriteAsync(args);
            case "pageReview":return RoomReview(Batch(Text(args,"batch_id")),single:true);
            case "roomReview":return RoomReview(Batch(Text(args,"batch_id")));
            case "upload":
                if(Capturing||_connecting||_tickRunning)throw new InvalidOperationException("请等待当前操作完成。");
                var uploadBatchId=Text(args,"batch_id");
                var uploadGroupId=Text(args,"group_id");
                var uploadScopeKey=Text(args,"scope_key");
                BatchRow[] roomSheets;
                if(uploadBatchId.Length>0&&_queue.FindBatch(uploadBatchId,_server) is not null)
                {
                    var scope=Batch(uploadBatchId);
                    uploadGroupId=scope.GroupId;
                    roomSheets=RoomSheets(scope);
                }
                else if(uploadGroupId.Length>0&&uploadScopeKey.Length>0)
                {
                    roomSheets=_queue.Batches(_server,group:uploadGroupId).Where(b=>OnlineWorkspace.ScopeKeyForLocal(b)==uploadScopeKey).ToArray();
                }
                else
                {
                    throw new InvalidOperationException("本批次暂无待上传的本地答卷。");
                }
                if(!_selfTest&&uploadGroupId.Length>0)await EnsureGroupWritableOnlineAsync(uploadGroupId);
                var retryFailed=args.TryGetProperty("retry_failed",out var retryEl)&&retryEl.ValueKind==JsonValueKind.True;
                if(retryFailed)
                {
                    foreach(var item in roomSheets.Where(b=>b.Status=="frozen"&&b.Error.StartsWith("同步被服务器拒绝")))
                    {
                        var activePages=_queue.Pages(item.Id).Where(p=>p.Status!="excluded").ToArray();
                        if(activePages.Length>0&&activePages.All(p=>p.Status is "pending" or "uploaded"&&p.RecognitionJson!="{}"))
                        {
                            try{_queue.PairLocally(item);}
                            catch(InvalidOperationException error){Freeze(item,error.Message);}
                        }
                    }
                    roomSheets=uploadBatchId.Length>0&&_queue.FindBatch(uploadBatchId,_server) is not null
                        ?RoomSheets(Batch(uploadBatchId))
                        :_queue.Batches(_server,group:uploadGroupId).Where(b=>OnlineWorkspace.ScopeKeyForLocal(b)==uploadScopeKey).ToArray();
                }
                if(roomSheets.Any(b=>b.Status=="frozen"||b.Status=="open"&&_queue.Pages(b.Id).Any(p=>p.Status!="excluded")))
                    throw new InvalidOperationException("请先核对本批次的异常或未完成答卷。");
                var ready=roomSheets.Where(b=>b.Status=="local_paired").ToArray();
                if(ready.Length==0)throw new InvalidOperationException("本批次暂无待上传答卷。");
                if(!_selfTest)await EnsureGroupWritableOnlineAsync(uploadGroupId,ready[0],opensFreshUnit:true);
                _roomUploadTask=UploadRoom(ready);return new{started=true};
            case "uploadNormal":
                return await StartNormalUploadAsync(args);
            case "refreshBatch":
                if(Capturing)throw new InvalidOperationException("请先停止采集再核查批次状态。");
                var refreshId=Text(args,"batch_id");
                var localRefresh=_queue.FindBatch(refreshId,_server);
                if(localRefresh is not null)await RefreshBatch(localRefresh);
                var refreshGid=Text(args,"group_id",localRefresh?.GroupId??"");
                if(refreshGid.Length>0)await SyncGroupAsync(refreshGid,force:true);
                return State(args);
            case "sendForReview":
                var reviewBatch=Batch(Text(args,"batch_id"));
                var allReviewPages=_queue.Pages(reviewBatch.Id);
                var reviewPage=allReviewPages.First(p=>p.CaptureId==Text(args,"page_id"));
                var completeSheetPages=ResolveCompleteSheetPagesForReview(reviewBatch,allReviewPages,[reviewPage],null);
                await SendPagesForReviewAsync(reviewBatch,completeSheetPages,_lifetime.Token);
                try{await SyncGroupAsync(reviewBatch.GroupId,force:true,targetScopeKey:OnlineWorkspace.ScopeKeyForLocal(reviewBatch));}catch(InvalidOperationException){}
                return State(args);
            case "retryPage":
                if(Capturing || _uploadGate.CurrentCount==0)throw new InvalidOperationException("请等待当前采集或上传完成。");
                var retryBatch=Batch(Text(args,"batch_id"));var retryPage=_queue.Pages(retryBatch.Id).First(p=>p.CaptureId==Text(args,"page_id"));
                if(retryPage.CloudReceived || retryPage.Status is "uploaded" or "excluded" || retryBatch.Status=="paired" ||
                   retryBatch.Error.StartsWith("原图已送交") || retryBatch.Error.StartsWith("同步被服务器拒绝"))
                    throw new InvalidOperationException("此页请通过异常核查处理。");
                var quality=JsonSerializer.Deserialize<QualityReport>(retryPage.QualityJson,new JsonSerializerOptions{PropertyNameCaseInsensitive=true});
                if(quality?.Issues is ["missing_markers"] && retryPage.Status=="blocked")
                {
                    quality=await Task.Run(()=>{
                        using var image=Image.FromFile(retryPage.Path);
                        return QualityInspector.Inspect(image,retryBatch,retryPage.Side,quality.Options);
                    },_lifetime.Token);
                    _queue.UpdateQualityReport(retryPage.CaptureId,quality);
                    if(!quality.Passed){
                        _queue.PageError(retryPage.CaptureId,quality.Summary,true);
                        Freeze(retryBatch,quality.Summary);
                        throw new InvalidOperationException(quality.Summary);
                    }
                }
                if(quality?.Passed!=true)throw new InvalidOperationException("该页未通过采集质量检查，请排除整张后重扫，或在管理端核查原卷。");
                if(HasManualReview(retryPage.RecognitionJson))
                    throw new InvalidOperationException("已人工更正的答卷请在核对界面编辑。");
                await Recognize(retryBatch,retryPage);
                if(!_queue.Pages(retryBatch.Id).Any(p=>p.Status=="blocked")){
                    TryPairLocallyWithAnomalySupport(retryBatch, throwOnIncomplete: true);
                }
                return State(args);
            case "exclude":
                if(Capturing||Stopping)throw new InvalidOperationException("请先停止采集。");
                var excludeBatchId = Text(args,"batch_id");
                var excludePageId = Text(args,"page_id");
                var excludeGroupId = Text(args,"group_id");
                var excludeSubId = Text(args,"linked_submission_id");
                await DeleteSheetAsync(excludeGroupId, excludeBatchId, excludePageId, excludeSubId, _lifetime.Token);
                Notify("已删除该扫描记录，可直接重扫。");
                return State(args);
            case "applyDuplicateDefaults":
                return await ApplyDuplicateDefaultsAsync(args);
            case "batchOperation":
                return StartBatchOperation(args);
            case "originalPage":
                if(args.TryGetProperty("cloud",out var remoteImage) && remoteImage.ValueKind==JsonValueKind.True)
                {
                    if(!_online || _recoveryOnly || _revoked || _api?.LoggedIn!=true)throw new InvalidOperationException("请连接服务器查看云端图像。");
                    return await _api.CloudPagePreview(Guid.Parse(Text(args,"batch_id")),Guid.Parse(Text(args,"page_id")),Text(args,"view")=="corrected",_lifetime.Token);
                }
                var original=_queue.Pages(Batch(Text(args,"batch_id")).Id).Single(p=>p.CaptureId==Text(args,"page_id"));
                var correctedPath=Path.Combine(_queue.Root,"processed",original.CaptureId,"normalized.png");
                bool corrected=Text(args,"view")=="corrected" && original.RecognitionJson!="{}" && File.Exists(correctedPath);
                var path=corrected?correctedPath:original.Path;
                var mime=Path.GetExtension(path)==".png"?"image/png":"image/jpeg";
                return new{url=$"data:{mime};base64,"+Convert.ToBase64String(await File.ReadAllBytesAsync(path)),corrected};
            case "preview":
                return await Preview(Text(args,"batch_id"),Text(args,"page_id"),Text(args,"question_id"));
            case "pendingTasks":
                var pendingCounts = _queue.PendingByBatch();
                return _queue.Batches(summaries:true,unfinished:true).Where(b => pendingCounts.ContainsKey(b.Id))
                    .GroupBy(b => (b.ServerUrl,b.ProjectId,b.GroupId,Scope:OnlineWorkspace.ScopeKeyForLocal(b)))
                    .Select(g => new { server_url=g.Key.ServerUrl,project_id=g.Key.ProjectId,group_id=g.Key.GroupId,scope_key=g.Key.Scope,
                        batch_id=g.First().Id,label=OnlineWorkspace.BatchDisplayName(g.First(),null),
                        pending=g.Sum(b=>pendingCounts[b.Id].Pending),blocked=g.Sum(b=>pendingCounts[b.Id].LocalBlocked+pendingCounts[b.Id].CloudBlocked),
                        unconfirmed=g.Sum(b=>pendingCounts[b.Id].ToConfirm) }).ToArray();
            case "onlinePage":
                if(Capturing || Processing || _uploadGate.CurrentCount==0 || _batchJobTask is { IsCompleted:false })
                    throw new InvalidOperationException("请等待采集、识读和上传完成后更新工作台。");
                MarkWebBuildLoaded();
                return new{page_url=PageUrl()};
            case "checkUpdate":return TriggerUpdateCheck();
            default:throw new InvalidOperationException("不支持的客户端命令。");
        }
    }

    public string PageUrl()=>new Uri(new Uri(_server),"../../scanner.html").AbsoluteUri;
    private static void Bind(BatchRow batch,string projectId,JsonElement group)
    {
        batch.ProjectId=projectId;batch.SubjectId=Text(group,"subject_id");batch.TemplateJson=group.GetProperty("template").GetRawText();batch.ConfigSha256=Text(group,"config_sha256");batch.RosterMode=Text(group,"roster_mode");
        RefreshBatchStatisticsMode(batch,group);
    }

    internal static bool RefreshBatchStatisticsMode(BatchRow batch,JsonElement group)
    {
        if(batch.Status=="paired"||string.IsNullOrEmpty(batch.ConfigSha256)||Text(group,"config_sha256")!=batch.ConfigSha256||
            !group.TryGetProperty("statistics_mode",out var mode)||mode.ValueKind!=JsonValueKind.True)return false;
        var template=JsonNode.Parse(batch.TemplateJson)!.AsObject();
        if(template["statistics_mode"]?.GetValueKind()==JsonValueKind.True)return false;
        template["statistics_mode"]=true;
        batch.TemplateJson=template.ToJsonString();
        return true;
    }
    private static bool IndependentCaptureUnits(BatchRow batch) => batch.Sides==1||batch.CaptureMode=="duplex";

    private bool CheckCapture(BatchRow batch,bool resumeInScope=false)
    {
        if(_revoked)throw new InvalidOperationException("设备授权已失效，请先核查授权。");
        if(resumeInScope&&batch.LocalGroupId.Length>0&&IndependentCaptureUnits(batch)
            &&(batch.Status!="open"||_queue.Pages(batch.Id).Count>0))return true;
        if(batch.Status!="open")throw new InvalidOperationException(batch.Error.Length>0?batch.Error:"该批次已关闭，请建立新批次。");
        if(batch.CaptureMode=="duplex")DuplexOrder.RequireComplete(batch,_queue.Pages(batch.Id));
        return false;
    }
    private static bool IsFatalPositioningError(string? failureCode, string? message)
    {
        if (!string.IsNullOrWhiteSpace(failureCode))
        {
            if (QualityReport.IsFatalIssue(failureCode) || failureCode is "low_dpi") return true;
            if (failureCode is "blur" or "blurry" or "candidate_issue" or "unmatched_candidate" or "duplicate_candidate" or "missing_subject_tag")
                return false;
        }
        if (string.IsNullOrWhiteSpace(message)) return false;
        var text = message.Trim();
        // Explicit non-positioning issues never halt capture.
        if (text.Contains("准考证", StringComparison.Ordinal)
            || text.Contains("考号", StringComparison.Ordinal)
            || text.Contains("填涂", StringComparison.Ordinal)
            || text.Contains("选科", StringComparison.Ordinal)
            || text.Contains("客观题", StringComparison.Ordinal)
            || text.Contains("重号", StringComparison.Ordinal)
            || text.Contains("重复扫描", StringComparison.Ordinal)
            || text.Contains("可能模糊", StringComparison.Ordinal)
            || text.Contains("candidate", StringComparison.OrdinalIgnoreCase)
            || text.Contains("roster", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }
        return text.Contains("定位", StringComparison.Ordinal)
            || text.Contains("对齐", StringComparison.Ordinal)
            || text.Contains("角标", StringComparison.Ordinal)
            || text.Contains("二维码", StringComparison.Ordinal)
            || text.Contains("纸型", StringComparison.Ordinal)
            || text.Contains("错印", StringComparison.Ordinal)
            || text.Contains("错面", StringComparison.Ordinal)
            || text.Contains("错卡", StringComparison.Ordinal)
            || text.Contains("翻面", StringComparison.Ordinal)
            || text.Contains("版本", StringComparison.Ordinal)
            || text.Contains("无法解码", StringComparison.Ordinal)
            || text.Contains("损坏", StringComparison.Ordinal)
            || text.Contains("分辨率", StringComparison.Ordinal)
            || text.Contains("像素", StringComparison.Ordinal)
            || text.Contains("尺寸", StringComparison.Ordinal)
            || text.Contains("marker", StringComparison.OrdinalIgnoreCase)
            || text.Contains("fiducial", StringComparison.OrdinalIgnoreCase)
            || text.Contains("rectif", StringComparison.OrdinalIgnoreCase)
            || text.Contains("homograph", StringComparison.OrdinalIgnoreCase)
            || text.Contains("resolution", StringComparison.OrdinalIgnoreCase)
            || text.Contains("qr", StringComparison.OrdinalIgnoreCase)
            || text.Contains("decode", StringComparison.OrdinalIgnoreCase);
    }

    private (string[] Reasons, bool CandidateIssue, bool UnmatchedCandidate, string CandidateStatus) EvaluateRecognitionAnomalies(
        BatchRow batch, PageRow page, JsonElement result)
    {
        var reasons = new List<string>();
        bool candidateIssue = false;
        bool unmatched = false;
        string candidateStatus = "";

        if (OnlineWorkspace.HasBlurOnlyQualityReport(page.QualityJson))
        {
            reasons.Add("页面可能模糊");
        }
        if (result.ValueKind == JsonValueKind.Object)
        {
            if (result.TryGetProperty("warnings", out var warnEl) && warnEl.ValueKind == JsonValueKind.Array)
            {
                foreach (var w in warnEl.EnumerateArray())
                {
                    var text = w.ValueKind == JsonValueKind.String ? w.GetString() : w.ToString();
                    if (!string.IsNullOrWhiteSpace(text) && !reasons.Contains(text)) reasons.Add(text);
                }
            }
            if (result.TryGetProperty("uncertain_marks", out var umEl) && umEl.ValueKind == JsonValueKind.Object)
            {
                reasons.Add("客观题或填涂结果存在不确定项");
            }
            else if (result.TryGetProperty("uncertain_marks", out var umArr) && umArr.ValueKind == JsonValueKind.Array && umArr.GetArrayLength() > 0)
            {
                reasons.Add("客观题或填涂结果存在不确定项");
            }
        }

        if (page.Side == "front" && !batch.StatisticsSheet)
        {
            var candidate = Text(result, "candidate_number").Trim();
            var expectedLen = OnlineWorkspace.CandidateLength(batch.TemplateJson);
            if (string.IsNullOrEmpty(candidate) || candidate.All(c => c == '?'))
            {
                candidateIssue = true;
                unmatched = true;
                candidateStatus = "blank";
                reasons.Add("准考证号未填涂（空白）");
            }
            else if (!OnlineWorkspace.ValidCandidateNumber(candidate, expectedLen))
            {
                candidateIssue = true;
                unmatched = true;
                candidateStatus = "invalid";
                reasons.Add($"准考证号缺填、多涂或位数不符（当前识读：{candidate}）");
            }
            else if (_packages.TryGetValue(batch.ProjectId, out var pkg)
                     && pkg.TryGetProperty("groups", out var groupsEl))
            {
                var group = groupsEl.EnumerateArray().FirstOrDefault(g => Text(g, "id") == batch.GroupId);
                if (group.ValueKind == JsonValueKind.Object)
                {
                    var directory = OnlineWorkspace.ReadRoster(group);
                    if (directory.Count > 0 && !directory.ContainsKey(candidate))
                    {
                        candidateIssue = true;
                        unmatched = true;
                        candidateStatus = "not_in_school";
                        reasons.Add($"准考证号 {candidate} 未在全校学生库中匹配到");
                    }
                    var sameGroupDup = (group.TryGetProperty("confirmed_candidates", out var known)
                                        && known.ValueKind == JsonValueKind.Array
                                        && known.EnumerateArray().Any(s => s.GetString() == candidate))
                                       || _queue.HasPairedCandidate(batch, candidate);
                    var otherGroupDup = !string.IsNullOrEmpty(batch.SubjectId) && groupsEl.EnumerateArray()
                        .Where(g => Text(g, "subject_id") == batch.SubjectId && Text(g, "id") != batch.GroupId)
                        .Any(g => g.TryGetProperty("confirmed_candidates", out var ok)
                                  && ok.ValueKind == JsonValueKind.Array
                                  && ok.EnumerateArray().Any(s => s.GetString() == candidate));
                    if (sameGroupDup || otherGroupDup)
                    {
                        candidateIssue = true;
                        if (candidateStatus.Length == 0) candidateStatus = "duplicate";
                        reasons.Add($"准考证号 {candidate} 存在重复扫描（同科/同批已有答卷）");
                    }
                }
            }
        }

        return (reasons.Distinct().ToArray(), candidateIssue, unmatched, candidateStatus);
    }

    private static string EnrichRecognitionWithAnomalies(
        JsonElement result, string[] reasons, bool candidateIssue, bool unmatched, string candidateStatus)
    {
        if (reasons.Length == 0 && !candidateIssue && !unmatched && candidateStatus.Length == 0)
            return result.GetRawText();
        var node = JsonNode.Parse(result.GetRawText())?.AsObject() ?? new JsonObject();
        var arr = new JsonArray();
        foreach (var r in reasons) arr.Add(r);
        node["anomaly_reasons"] = arr;
        node["candidate_issue"] = candidateIssue;
        node["unmatched_candidate"] = unmatched;
        if (candidateStatus.Length > 0) node["candidate_status"] = candidateStatus;
        if (reasons.Length > 0) node["scanner_issue"] = string.Join("；", reasons);
        return node.ToJsonString();
    }

    private void PersistLocalPairs(BatchRow batch, string pairsJson)
    {
        var cs = new SqliteConnectionStringBuilder { DataSource = Path.Combine(_queue.Root, "queue.sqlite3"), Mode = SqliteOpenMode.ReadWrite }.ToString();
        using var db = new SqliteConnection(cs);
        db.Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = "PRAGMA busy_timeout=5000; UPDATE batches SET local_pairs_json=$pairs,status='local_paired',error='' WHERE id=$id";
        cmd.Parameters.AddWithValue("$pairs", pairsJson);
        cmd.Parameters.AddWithValue("$id", batch.Id);
        cmd.ExecuteNonQuery();
        batch.LocalPairsJson = pairsJson;
        batch.Status = "local_paired";
        batch.Error = "";
    }

    private bool TryPairLocallyWithAnomalySupport(BatchRow batch, bool throwOnIncomplete = false)
    {
        try
        {
            _queue.PairLocally(batch);
            return true;
        }
        catch (InvalidOperationException error)
        {
            var pages = _queue.Pages(batch.Id).Where(p => p.Status != "excluded").ToList();
            var canFallbackPair = pages.Count > 0
                && pages.All(p => p.Status == "pending" && p.RecognitionJson != "{}" && !p.IsFatalPositioningError);
            if (canFallbackPair)
            {
                try
                {
                    var pairsJson = OnlineWorkspace.BuildDeterministicPairsJson(batch, pages);
                    PersistLocalPairs(batch, pairsJson);
                    return true;
                }
                catch (InvalidOperationException fallbackError)
                {
                    Freeze(batch, fallbackError.Message);
                    if (throwOnIncomplete) throw;
                    return false;
                }
            }
            Freeze(batch, error.Message);
            if (throwOnIncomplete) throw;
            return false;
        }
    }

    private string? CandidateIssue(BatchRow batch,string candidate)
    {
        if(!OnlineWorkspace.ValidCandidateNumber(candidate,OnlineWorkspace.CandidateLength(batch.TemplateJson)))return "准考证号未填清或位数不符，请核对原图。";
        var group=_packages[batch.ProjectId].GetProperty("groups").EnumerateArray().First(g=>Text(g,"id")==batch.GroupId);
        if((group.TryGetProperty("confirmed_candidates",out var known)&&known.EnumerateArray().Any(s=>s.GetString()==candidate))||
            _queue.HasPairedCandidate(batch,candidate))
            return "已扫描此准考证号，请核对原图";
        return null;
    }
    private async Task Recognize(BatchRow batch,PageRow page)
    {
        string[] reasons;
        bool candidateIssue, unmatched;
        string candidateStatus;
        try{
            var result=await _worker.Recognize(batch,page,_lifetime.Token);
            (reasons, candidateIssue, unmatched, candidateStatus) = EvaluateRecognitionAnomalies(batch, page, result);
            var enriched = EnrichRecognitionWithAnomalies(result, reasons, candidateIssue, unmatched, candidateStatus);
            // Non-positioning recognition issues stay pending (never blocked/frozen) so the sheet
            // keeps its sequence and uploads automatically into the backend correction workbench.
            _queue.PageRecognized(page.CaptureId, enriched, issue: null);
            page.RecognitionJson = enriched;
            page.Status = "pending";
            page.Error = "";
        }
        catch(Exception error)when(error is not (OutOfMemoryException or OperationCanceledException)){
            _queue.PageError(page.CaptureId,error.Message,true);Freeze(batch,error.Message);throw;
        }
        if(reasons.Length>0){
            var summary = string.Join("；", reasons);
            RecordRecognition(batch.ServerUrl, candidateIssue ? "candidate_issue" : "blur", summary);
            NotifyThrottled($"已标记异常卷（将自动上传后台核查）：{summary}");
        }else{
            NotifyThrottled();
        }
    }

    private void MaybeTriggerFatalPaperAutoStop(BatchRow batch, PageRow page, string reason, string failureCode)
    {
        if (!Capturing || _captureStopping || !_captureStopOnFatalError) return;
        if (!IsFatalPositioningError(failureCode, reason)) return;
        if (!_activeCapturePages.ContainsKey(page.CaptureId)) return;
        var cleanReason = string.IsNullOrWhiteSpace(reason) ? "纸张质量或定位异常" : reason.Trim();
        if (Interlocked.CompareExchange(ref _captureFatalStopReason, cleanReason, null) is not null) return;
        _captureStopping = true;
        var sideLabel = page.Side == "back" ? "背面" : "正面";
        _captureIssue = new CaptureIssue(
            batch.GroupId,
            OnlineWorkspace.PoolScopeKey(batch.GroupId),
            $"检测到纸张致命错误（第 {page.Sequence} 张{sideLabel}：{cleanReason}），已自动停止进纸，请检查纸张放置或输稿器后再继续。");
        _diagnostics.Record(
            _diagnostics.ScopeFor(batch.ServerUrl),
            "capture_auto_stopped",
            "warning",
            pages: 1,
            failed: 1,
            reason: failureCode,
            detail: cleanReason);
        try { _captureCancel?.Cancel(); } catch (ObjectDisposedException) { }
        Notify($"纸张致命错误，已自动停止进纸：{cleanReason}");
    }
    private void ResumeRecognition()
    {
        foreach(var pending in _queue.Batches(_server,unfinished:true).Where(b=>_packages.ContainsKey(b.ProjectId)).OrderBy(b=>b.CreatedAt))
            foreach(var page in _queue.Pages(pending.Id).Where(p=>p.Status=="pending"&&p.RecognitionJson=="{}").OrderBy(p=>p.Sequence).ThenByDescending(p=>p.Side=="front"))
                EnqueueRecognition(pending,page);
        foreach(var pending in _queue.Batches(_server,unfinished:true).Where(b=>b.Status=="open"&&_packages.ContainsKey(b.ProjectId)))
            TryPairRecognized(pending);
    }

    private void TryPairRecognized(BatchRow batch)
    {
        if(batch.Sides!=1&&batch.CaptureMode!="duplex")return;
        var pages=_queue.Pages(batch.Id).Where(p=>p.Status!="excluded").ToArray();
        if(pages.Length==batch.Sides&&pages.All(p=>p.Status=="pending"&&p.RecognitionJson!="{}"))
        {
            TryPairLocallyWithAnomalySupport(batch);
        }
    }

    private void EnqueueRecognition(BatchRow batch,PageRow page)
    {
        if(!_queuedPages.TryAdd(page.CaptureId,0))return;
        Interlocked.Increment(ref _processingCount);
        if(!_recognitionJobs.Writer.TryWrite((batch,page))){_queuedPages.TryRemove(page.CaptureId,out _);Interlocked.Decrement(ref _processingCount);}
    }

    private void RecordRecognition(string server, string? failure = null, string? detail = null)
    {
        var scope = _diagnostics.ScopeFor(server);
        if (scope is null) return;
        lock (_recognitionDiagnosticsLock)
        {
            if (_recognitionDiagnosticScope != scope) FlushRecognitionDiagnostics();
            _recognitionDiagnosticScope = scope;
            if (failure is null) _recognizedForDiagnostics++;
            else
            {
                _recognitionFailuresForDiagnostics[failure] = _recognitionFailuresForDiagnostics.GetValueOrDefault(failure) + 1;
                if (!string.IsNullOrWhiteSpace(detail))
                    _recognitionFailureDetails[failure] = detail.Trim();
            }
            if (_recognizedForDiagnostics + _recognitionFailuresForDiagnostics.Values.Sum() >= 25)
                FlushRecognitionDiagnostics();
        }
    }

    private void FlushRecognitionDiagnostics()
    {
        lock (_recognitionDiagnosticsLock)
        {
            if (_recognizedForDiagnostics > 0)
                _diagnostics.Record(_recognitionDiagnosticScope, "recognition_completed", pages: _recognizedForDiagnostics);
            foreach (var (reason, count) in _recognitionFailuresForDiagnostics)
            {
                _recognitionFailureDetails.TryGetValue(reason, out var detail);
                _diagnostics.Record(_recognitionDiagnosticScope, "recognition_failed", "warning", pages: count, failed: count, reason: reason, detail: detail);
            }
            _recognizedForDiagnostics = 0;
            _recognitionFailuresForDiagnostics.Clear();
            _recognitionFailureDetails.Clear();
        }
    }

    private async Task ProcessRecognition()
    {
        var inFlight = new List<Task>();
        async Task RunOneJobAsync((BatchRow Batch, PageRow Page) job)
        {
            var batch = job.Batch;
            var page = job.Page;
            try
            {
                if (_lifetime.IsCancellationRequested) return;
                using (var image = Image.FromFile(page.Path))
                {
                    var report = QualityInspector.Inspect(image, batch, page.Side, QualityOptions.Load(_queue.Root));
                    if (_lifetime.IsCancellationRequested) return;
                    if (new FileInfo(page.Path).Length > 160 * 1024 * 1024)
                        report = report with { Issues = [.. report.Issues, "too_large"] };
                    _queue.SaveQuality(page.CaptureId, report);
                    page.QualityJson = JsonSerializer.Serialize(report, JsonSerializerOptions.Web);
                    var fatalIssues = report.Issues.Where(QualityReport.IsFatalIssue).ToArray();
                    if (fatalIssues.Length > 0)
                    {
                        _queue.PageError(page.CaptureId, report.Summary, true);
                        Freeze(batch, report.Summary);
                        var failureCode = ScannerDiagnostics.RecognitionFailure(fatalIssues[0]);
                        var cornerDetail = fatalIssues.Contains("missing_markers") ? report.FormatCornerDetail() : null;
                        RecordRecognition(batch.ServerUrl, failureCode, cornerDetail);
                        MaybeTriggerFatalPaperAutoStop(batch, page, report.Summary, failureCode);
                        return;
                    }
                    if (!report.Passed)
                    {
                        // Non-fatal quality warnings (e.g., blur only) do not halt capture or block auto-upload.
                        RecordRecognition(batch.ServerUrl, ScannerDiagnostics.RecognitionFailure(report.Issues[0]), report.Summary);
                    }
                }
                if (_lifetime.IsCancellationRequested) return;
                await Recognize(batch, page);
                lock (_pairLock) { TryPairRecognized(batch); }
                RecordRecognition(batch.ServerUrl);
            }
            catch (OperationCanceledException) when (_lifetime.IsCancellationRequested) { throw; }
            catch (CandidateRecognitionIssueException error)
            {
                if (_lifetime.IsCancellationRequested) return;
                RecordRecognition(batch.ServerUrl, "candidate_issue", error.Message);
                _queue.PageError(page.CaptureId, error.Message, true);
                Freeze(batch, error.Message);
            }
            catch (Exception error) when (error is not OutOfMemoryException)
            {
                if (_lifetime.IsCancellationRequested) return;
                RecordRecognition(batch.ServerUrl, "recognition_error", error.Message);
                _queue.PageError(page.CaptureId, error.Message, true);
                Freeze(batch, error.Message);
                if (IsFatalPositioningError(null, error.Message))
                    MaybeTriggerFatalPaperAutoStop(batch, page, error.Message, "recognition_error");
            }
            finally
            {
                _queuedPages.TryRemove(page.CaptureId, out _);
                var remaining = Interlocked.Decrement(ref _processingCount);
                if (remaining == 0 && !Capturing) FlushRecognitionDiagnostics();
                if (remaining == 0 && !_lifetime.IsCancellationRequested)
                    Notify(Capturing ? "已收图像均已识读，等待后续图像。" : "本地识读完成，请核对考号、缺考标记及待处理页面。");
                else NotifyThrottled();
            }
        }

        try
        {
            await foreach (var job in _recognitionJobs.Reader.ReadAllAsync(_lifetime.Token))
            {
                var target = ActiveRecognitionConcurrency();
                _worker.SetConcurrency(target);
                inFlight.RemoveAll(t => t.IsCompleted);
                while (inFlight.Count >= target)
                {
                    var done = await Task.WhenAny(inFlight);
                    inFlight.Remove(done);
                    await done;
                    target = ActiveRecognitionConcurrency();
                    _worker.SetConcurrency(target);
                }
                inFlight.Add(Task.Run(() => RunOneJobAsync(job), _lifetime.Token));
            }
            if (inFlight.Count > 0) await Task.WhenAll(inFlight);
        }
        catch (OperationCanceledException) when (_lifetime.IsCancellationRequested) { }
        finally
        {
            if (inFlight.Count > 0)
            {
                try { await Task.WhenAll(inFlight).WaitAsync(TimeSpan.FromSeconds(5)); }
                catch { }
            }
            FlushRecognitionDiagnostics();
        }
    }

    private BatchRow EnsurePoolCaptureAnchor(string groupId, string firstSide = "front", string statisticsGradeId = "")
    {
        if (!_packages.TryGetValue(_project, out var project))
            throw new InvalidOperationException("请先打开考试项目。");
        var selected = project.GetProperty("groups").EnumerateArray().FirstOrDefault(g => Text(g, "id") == groupId);
        if (selected.ValueKind == JsonValueKind.Undefined)
            throw new InvalidOperationException("当前题卡组不在项目配置中，请刷新项目。");
        if (selected.TryGetProperty("frozen", out var fr) && fr.GetBoolean())
            throw new InvalidOperationException("该题卡成绩已发布锁定，不能继续扫描。");
        var template = selected.GetProperty("template");
        var sides = template.GetProperty("sides").GetInt32();
        var mode = sides == 2 ? "duplex" : "separate";
        var gradedStatistics = selected.TryGetProperty("statistics_mode", out var sm) && sm.ValueKind == JsonValueKind.True;
        string[] allowedGrades = gradedStatistics && selected.TryGetProperty("grade_ids", out var gids) && gids.ValueKind == JsonValueKind.Array
            ? gids.EnumerateArray().Select(id => id.GetString() ?? "").Where(id => id.Length > 0).ToArray() : [];
        if (statisticsGradeId.Length == 0 && allowedGrades.Length == 1) statisticsGradeId = allowedGrades[0];
        if (statisticsGradeId.Length > 0 && !allowedGrades.Contains(statisticsGradeId))
            throw new InvalidOperationException("请选择此统计题卡的适用年级。");

        var poolGroupId = OnlineWorkspace.PoolScopeKey(groupId);
        var created = new BatchRow
        {
            Id = Guid.NewGuid().ToString(),
            ServerUrl = _server,
            GroupId = groupId,
            StatisticsGradeId = statisticsGradeId,
            Label = "扫描池",
            LocalGroupId = poolGroupId,
            ExpectedCount = 0,
            Room = "",
            Paper = Text(template, "paper"),
            Sides = sides,
            CaptureMode = mode,
            BackOrder = "same",
            TemplateId = Text(template, "id"),
            TemplateRevision = template.GetProperty("revision").GetInt32(),
            RoomTagsJson = "[]",
        };
        if (mode == "duplex")
        {
            created.DuplexFirstSide = firstSide is "front" or "back" ? firstSide : "front";
        }
        Bind(created, _project, selected);
        _queue.AddBatch(created);
        _queue.SaveDesktopBatch(created);
        return created;
    }

    private const string SpoolManifestFileName = "spool-session.json";
    private static readonly string[] SpoolImageExtensions = [".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp"];

    private sealed record SpoolSessionManifest(
        int SchemaVersion,
        string CreatedAt,
        string ServerUrl,
        string ProjectId,
        string GroupId,
        string LocalGroupId,
        string BatchId,
        string ActiveBatchId,
        string TemplateId,
        int TemplateRevision,
        string ConfigSha256,
        string Paper,
        int Sides,
        string CaptureMode,
        string DuplexFirstSide,
        string BackOrder,
        string Side,
        int JpegQuality,
        string StatisticsGradeId,
        string Label,
        string Room,
        int ExpectedCount,
        string RoomTagsJson,
        string TemplateJson,
        bool SplitSheets,
        bool ResumeInScope);

    private static string[] ListSpoolImages(string spoolDir)
    {
        if (!Directory.Exists(spoolDir)) return [];
        return Directory.EnumerateFiles(spoolDir)
            .Where(path => SpoolImageExtensions.Contains(Path.GetExtension(path), StringComparer.OrdinalIgnoreCase))
            .OrderBy(path => Path.GetFileName(path), StringComparer.OrdinalIgnoreCase)
            .ToArray();
    }

    private static void SaveSpoolManifest(string spoolDir, BatchRow anchor, BatchRow active, string side, int jpegQuality, bool splitSheets, bool resumeInScope)
    {
        var manifest = new SpoolSessionManifest(
            SchemaVersion: 1,
            CreatedAt: DateTimeOffset.Now.ToString("O"),
            ServerUrl: anchor.ServerUrl,
            ProjectId: anchor.ProjectId,
            GroupId: anchor.GroupId,
            LocalGroupId: anchor.LocalGroupId,
            BatchId: anchor.Id,
            ActiveBatchId: active.Id,
            TemplateId: anchor.TemplateId,
            TemplateRevision: anchor.TemplateRevision,
            ConfigSha256: anchor.ConfigSha256,
            Paper: anchor.Paper,
            Sides: anchor.Sides,
            CaptureMode: anchor.CaptureMode,
            DuplexFirstSide: active.DuplexFirstSide.Length > 0 ? active.DuplexFirstSide : anchor.DuplexFirstSide,
            BackOrder: anchor.BackOrder,
            Side: side,
            JpegQuality: jpegQuality,
            StatisticsGradeId: anchor.StatisticsGradeId,
            Label: anchor.Label,
            Room: anchor.Room,
            ExpectedCount: anchor.ExpectedCount,
            RoomTagsJson: anchor.RoomTagsJson,
            TemplateJson: anchor.TemplateJson,
            SplitSheets: splitSheets,
            ResumeInScope: resumeInScope);
        Save(Path.Combine(spoolDir, SpoolManifestFileName), JsonSerializer.Serialize(manifest));
    }

    private static void CleanupSpoolDirIfEmpty(string spoolDir)
    {
        if (!Directory.Exists(spoolDir)) return;
        if (ListSpoolImages(spoolDir).Length > 0) return;
        try
        {
            var manifestPath = Path.Combine(spoolDir, SpoolManifestFileName);
            if (File.Exists(manifestPath)) File.Delete(manifestPath);
            // Delete any stray incomplete .part files only when no completed images remain.
            foreach (var part in Directory.EnumerateFiles(spoolDir, "*.part"))
            {
                try { File.Delete(part); } catch { }
            }
            if (!Directory.EnumerateFileSystemEntries(spoolDir).Any())
                Directory.Delete(spoolDir, recursive: false);
        }
        catch { }
    }

    internal int RecoverSpoolDirectories()
    {
        var spoolRoot = Path.Combine(_queue.Root, "spool");
        if (!Directory.Exists(spoolRoot)) return 0;
        var recoveredTotal = 0;
        var failedDirs = 0;
        string? lastError = null;

        foreach (var spoolDir in Directory.EnumerateDirectories(spoolRoot).OrderBy(d => Directory.GetCreationTimeUtc(d)).ThenBy(d => d, StringComparer.OrdinalIgnoreCase))
        {
            var manifestPath = Path.Combine(spoolDir, SpoolManifestFileName);
            var images = ListSpoolImages(spoolDir);
            if (images.Length == 0)
            {
                CleanupSpoolDirIfEmpty(spoolDir);
                continue;
            }
            if (!File.Exists(manifestPath))
            {
                // Keep orphaned spool images intact so nothing is silently deleted.
                failedDirs++;
                lastError ??= "暂存目录缺少会话清单，已保留原图文件。";
                continue;
            }

            SpoolSessionManifest? manifest;
            try
            {
                manifest = JsonSerializer.Deserialize<SpoolSessionManifest>(File.ReadAllText(manifestPath));
            }
            catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
            {
                failedDirs++;
                lastError ??= ex.Message;
                continue;
            }
            if (manifest is null) continue;

            var anchor = _queue.FindBatch(manifest.BatchId, manifest.ServerUrl) ?? new BatchRow
            {
                Id = manifest.BatchId,
                ServerUrl = manifest.ServerUrl,
                ProjectId = manifest.ProjectId,
                GroupId = manifest.GroupId,
                LocalGroupId = manifest.LocalGroupId,
                StatisticsGradeId = manifest.StatisticsGradeId,
                Label = manifest.Label,
                Room = manifest.Room,
                ExpectedCount = manifest.ExpectedCount,
                Paper = manifest.Paper,
                Sides = manifest.Sides,
                CaptureMode = manifest.CaptureMode,
                DuplexFirstSide = manifest.DuplexFirstSide,
                BackOrder = manifest.BackOrder,
                TemplateId = manifest.TemplateId,
                TemplateRevision = manifest.TemplateRevision,
                ConfigSha256 = manifest.ConfigSha256,
                RoomTagsJson = manifest.RoomTagsJson,
                TemplateJson = manifest.TemplateJson,
                Status = "open",
            };

            var expected = anchor.Sides == 2 && anchor.CaptureMode == "duplex" ? 2 : 1;
            var splitSheets = manifest.SplitSheets;
            BatchRow? session = null;
            var collected = 0;
            var freshUnit = true;

            // Check if the interrupted active batch can accept the remaining face(s) of the in-progress sheet
            // (even if face 1's async quality pre-check already marked it frozen).
            var candidateId = !string.IsNullOrEmpty(manifest.ActiveBatchId) ? manifest.ActiveBatchId : manifest.BatchId;
            var existingActive = !string.IsNullOrEmpty(candidateId) ? _queue.FindBatch(candidateId, manifest.ServerUrl) : null;
            if (existingActive is not null && existingActive.Status is "open" or "frozen")
            {
                var existingCount = _queue.Pages(existingActive.Id).Count(p => p.Status != "excluded");
                if (existingCount < expected)
                {
                    session = existingActive;
                    collected = existingCount;
                    freshUnit = false;
                }
            }
            if (session is null) session = anchor;

            var dirFailed = false;
            foreach (var imgPath in images)
            {
                try
                {
                    if (collected == expected && IndependentCaptureUnits(anchor))
                    {
                        collected = 0;
                        freshUnit = splitSheets;
                    }
                    if (freshUnit)
                    {
                        session = anchor.CopyForNextSheet();
                        session.Id = Guid.NewGuid().ToString();
                        session.Status = "open";
                        session.Error = "";
                        session.LocalPairsJson = "[]";
                        if (anchor.CaptureMode == "duplex" && !string.IsNullOrEmpty(manifest.DuplexFirstSide))
                            session.DuplexFirstSide = manifest.DuplexFirstSide;
                        _queue.AddBatch(session);
                        _queue.SaveDesktopBatch(session);
                        freshUnit = false;
                    }
                    var page = _queue.AddPageFromFile(session, manifest.Side, imgPath, deferInspection: true, jpegQuality: manifest.JpegQuality, allowFrozenRecovery: true);
                    collected++;
                    recoveredTotal++;
                    if (_packages.ContainsKey(session.ProjectId))
                        EnqueueRecognition(session, page);
                }
                catch (Exception ex) when (ex is not OutOfMemoryException)
                {
                    dirFailed = true;
                    failedDirs++;
                    lastError ??= ex.Message;
                    break;
                }
            }

            if (!dirFailed && collected > 0 && collected < expected && session is not null)
            {
                try { _queue.MarkCaptureIncomplete(session.Id); } catch { }
            }
            if (!dirFailed)
            {
                CleanupSpoolDirIfEmpty(spoolDir);
            }
        }

        if (recoveredTotal > 0)
        {
            _message = failedDirs > 0
                ? $"已自动找回 {recoveredTotal} 张上次写盘中断保留的扫描原图，仍有部分暂存目录待空间恢复后重试（{lastError}）。"
                : $"已自动找回 {recoveredTotal} 张上次写盘中断保留的扫描原图，可继续核对与上传。";
        }
        else if (failedDirs > 0)
        {
            _message = $"检测到上次中断保留的扫描原图暂未完成入队（{lastError}），原图文件已安全保留在本地 spool 目录。";
        }
        return recoveredTotal;
    }

    private Task<string?> CaptureFromHostAsync(
        BatchRow batch,
        string driver,
        string deviceId,
        ScanCaptureSettings effectiveSettings,
        string side,
        string? external,
        bool resumeInScope = false)
    {
        var spoolDir = Path.Combine(_queue.Root, "spool", Guid.NewGuid().ToString("N"));
        return CaptureSpoolStreamAsync(
            batch,
            effectiveSettings,
            side,
            resumeInScope,
            spoolDir,
            (onPageFile, stopToken) => external is not null
                ? DevicePlugin.AcquireToSpool(external, driver, deviceId, batch.Paper, batch.CaptureMode == "duplex",
                    effectiveSettings, spoolDir, onPageFile, stopToken)
                : _deviceHost.AcquireAsync(
                driver,
                deviceId,
                batch.Paper,
                batch.CaptureMode == "duplex",
                effectiveSettings,
                spoolDir,
                onPageFile,
                stopToken));
    }

    private void RefreshCaptureCapacity(bool force = false)
    {
        lock (_captureCapacityLock)
        {
            var now = Environment.TickCount64;
            if (!force && now - _lastCapacityCheck < 500) return;
            _lastCapacityCheck = now;
            try
            {
                _captureCapacity = _queue.ReadCaptureCapacity();
                _captureCapacityError = null;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or Microsoft.Data.Sqlite.SqliteException)
            {
                _captureCapacityError = "暂时无法核对待传队列空间，请检查扫描磁盘后重试。";
            }
        }
    }

    private string? CapacityPauseReason(string side, long limit = CaptureCapacity.Limit) =>
        _captureCapacityError ?? _captureCapacity?.PauseReason(side == "back", limit);

    private void EnsureCaptureCapacity(string side)
    {
        RefreshCaptureCapacity(force:true);
        if (CapacityPauseReason(side) is { } reason)
        {
            Notify(reason);
            throw new InvalidOperationException(reason);
        }
    }

    private void PauseCaptureForCapacity(CancellationTokenSource capture, string reason)
    {
        _captureStopping = true;
        Notify($"正在暂停进纸。{reason}");
        capture.Cancel();
    }

    internal async Task<string?> CaptureSpoolStreamAsync(
        BatchRow batch,
        ScanCaptureSettings effectiveSettings,
        string side,
        bool resumeInScope,
        string spoolDir,
        Func<Func<string, Task>, CancellationToken, Task<bool>> runProducer,
        Func<BatchRow, string, string, bool, int, PageRow>? ingestFile = null,
        long pendingByteLimit = CaptureCapacity.Limit)
    {
        var capture = _captureCancel ??= new CancellationTokenSource();
        using var ingestAbort = new CancellationTokenSource();
        _captureIssue = null;
        _captureFatalStopReason = null;
        _activeCapturePages.Clear();
        var collected = 0;
        var count = 0;
        var produced = 0;
        string? capacityPause = null;
        var offered = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var diagnosticScope = _diagnostics.ScopeFor(batch.ServerUrl);
        var expected = batch.Sides == 2 && batch.CaptureMode == "duplex" ? 2 : 1;
        var session = batch;
        Directory.CreateDirectory(spoolDir);
        _diagnostics.Record(diagnosticScope, "capture_started");

        var ingestChannel = Channel.CreateBounded<string>(new BoundedChannelOptions(32)
        {
            SingleWriter = true,
            SingleReader = true,
            FullMode = BoundedChannelFullMode.Wait,
        });

        var freshUnit = resumeInScope && CheckCapture(batch, resumeInScope: true);
        var splitSheets = IndependentCaptureUnits(batch) && (!resumeInScope || batch.LocalGroupId.Length > 0);
        SaveSpoolManifest(spoolDir, batch, session, side, effectiveSettings.JpegQuality, splitSheets, resumeInScope);

        var doIngest = ingestFile ?? ((s, sd, path, defer, q) => _queue.AddPageFromFile(s, sd, path, defer, q));
        Exception? ingestError = null;
        var ingestFailed = 0;

        var ingestTask = Task.Run(async () =>
        {
            try
            {
                await foreach (var spoolFile in ingestChannel.Reader.ReadAllAsync(CancellationToken.None).ConfigureAwait(false))
                {
                    if (Volatile.Read(ref ingestFailed) != 0) break;
                    if (collected == expected && IndependentCaptureUnits(batch))
                    {
                        collected = 0;
                        freshUnit = splitSheets;
                    }
                    if (freshUnit)
                    {
                        session = batch.CopyForNextSheet();
                        session.Id = Guid.NewGuid().ToString();
                        session.Status = "open";
                        session.Error = "";
                        session.LocalPairsJson = "[]";
                        _queue.AddBatch(session);
                        _queue.SaveDesktopBatch(session);
                        freshUnit = false;
                    }
                    var page = doIngest(session, side, spoolFile, true, effectiveSettings.JpegQuality);
                    _activeCapturePages.TryAdd(page.CaptureId, 0);
                    collected++;
                    count++;
                    if (count % 25 == 0) _diagnostics.Record(diagnosticScope, "capture_progress", pages: count);
                    EnqueueRecognition(session, page);
                    NotifyThrottled($"已采集 {count} 面，后台识读中…");
                }
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                ingestError = ex;
                Interlocked.Exchange(ref ingestFailed, 1);
                _captureStopping = true;
                try { ingestAbort.Cancel(); } catch (ObjectDisposedException) { }
                try { capture.Cancel(); } catch (ObjectDisposedException) { }
            }
        });

        string? ReportIngestFailure(Exception err)
        {
            var remaining = ListSpoolImages(spoolDir).Length;
            try { SaveSpoolManifest(spoolDir, batch, session, side, effectiveSettings.JpegQuality, splitSheets, resumeInScope); } catch { }
            var msg = remaining > 0
                ? $"本地写盘或入队失败（{err.Message}），已立即停止扫描并保留 {remaining} 张暂存原图（重启扫描端后将自动找回入队）。"
                : $"本地写盘或入队失败（{err.Message}），已立即停止扫描，请检查磁盘空间与权限。";
            _diagnostics.Record(diagnosticScope, "capture_failed", "error", pages: count, failed: Math.Max(1, remaining), reason: "disk_write_error", detail: err.Message);
            _captureIssue = new CaptureIssue(batch.GroupId, OnlineWorkspace.PoolScopeKey(batch.GroupId), msg);
            Notify(msg);
            return msg;
        }

        try
        {
            var completedNormally = await runProducer(
                async filePath =>
                {
                    if (!offered.Add(filePath)) return;
                    await ingestChannel.Writer.WriteAsync(filePath, ingestAbort.Token).ConfigureAwait(false);
                    produced++;
                    if (capture.IsCancellationRequested || produced % expected != 0) return;
                    RefreshCaptureCapacity(force:pendingByteLimit != CaptureCapacity.Limit);
                    if (CapacityPauseReason(side, pendingByteLimit) is not { } reason) return;
                    capacityPause = reason;
                    PauseCaptureForCapacity(capture, reason);
                },
                capture.Token).ConfigureAwait(false);

            // A stopped external plugin may finish writing trailing files after its final notification.
            foreach (var filePath in ListSpoolImages(spoolDir))
                if (offered.Add(filePath))
                    await ingestChannel.Writer.WriteAsync(filePath, ingestAbort.Token).ConfigureAwait(false);
            ingestChannel.Writer.TryComplete();
            await ingestTask.ConfigureAwait(false);

            if (ingestError is not null)
                return ReportIngestFailure(ingestError);

            if (capacityPause is not null)
            {
                _diagnostics.Record(diagnosticScope, "capture_stopped", pages: count, reason: "queue_capacity");
                Notify($"进纸已暂停，已采集页面已保留。{capacityPause}");
                return null;
            }
            if (!completedNormally)
            {
                if (_captureFatalStopReason is { } fatalReason)
                {
                    _diagnostics.Record(diagnosticScope, "capture_stopped", "warning", pages: count, reason: "fatal_paper_error", detail: fatalReason);
                    Notify($"因纸张致命错误已自动停止进纸：{fatalReason}");
                    return null;
                }
                _diagnostics.Record(diagnosticScope, "capture_stopped", pages: count, reason: "cancelled");
                Notify(Processing ? "扫描已停止，已采集页面继续在后台识读。" : "扫描已停止。");
                return null;
            }
            if (count == 0) _diagnostics.Record(diagnosticScope, "capture_failed", "warning", pages: 0, reason: "no_pages");
            else _diagnostics.Record(diagnosticScope, "capture_completed", pages: count);
            Notify(Processing ? "进纸已结束，正在完成后台识读。" : "采集完成，答卷已保存在本机。");
            return null;
        }
        catch (OperationCanceledException)
        {
            ingestChannel.Writer.TryComplete();
            await ingestTask.ConfigureAwait(false);
            if (ingestError is not null)
                return ReportIngestFailure(ingestError);
            if (capacityPause is not null)
            {
                _diagnostics.Record(diagnosticScope, "capture_stopped", pages: count, reason: "queue_capacity");
                Notify($"进纸已暂停，已采集页面已保留。{capacityPause}");
                return null;
            }
            if (_captureFatalStopReason is { } fatalReason)
            {
                _diagnostics.Record(diagnosticScope, "capture_stopped", "warning", pages: count, reason: "fatal_paper_error", detail: fatalReason);
                Notify($"因纸张致命错误已自动停止进纸：{fatalReason}");
                return null;
            }
            _diagnostics.Record(diagnosticScope, "capture_stopped", pages: count, reason: "cancelled");
            Notify("扫描已停止，已采集页面继续在后台识读。");
            return null;
        }
        catch (Exception error) when (error is not OutOfMemoryException)
        {
            ingestChannel.Writer.TryComplete();
            await ingestTask.ConfigureAwait(false);
            if (ingestError is not null)
                return ReportIngestFailure(ingestError);
            var remaining = ListSpoolImages(spoolDir).Length;
            if (remaining > 0)
            {
                try { SaveSpoolManifest(spoolDir, batch, session, side, effectiveSettings.JpegQuality, splitSheets, resumeInScope); } catch { }
            }
            var msg = remaining > 0
                ? $"{error.Message}（已保留 {remaining} 张暂存原图，重启后自动找回）"
                : error.Message;
            _diagnostics.Record(diagnosticScope, "capture_failed", "error", pages: count, reason: ScannerDiagnostics.CaptureFailure(error), detail: error.Message);
            _captureIssue = new CaptureIssue(batch.GroupId, OnlineWorkspace.PoolScopeKey(batch.GroupId), msg);
            Notify(msg);
            return msg;
        }
        finally
        {
            var remainingImages = ListSpoolImages(spoolDir).Length;
            try
            {
                // Only freeze an incomplete duplex sheet when no remaining spool images are waiting to complete it on recovery.
                if (collected > 0 && collected < expected && remainingImages == 0)
                    _queue.MarkCaptureIncomplete(session.Id);
                else if (remainingImages > 0)
                {
                    try { SaveSpoolManifest(spoolDir, batch, session, side, effectiveSettings.JpegQuality, splitSheets, resumeInScope); } catch { }
                }
            }
            finally
            {
                _captureStopping = false;
                _captureCancel = null;
                capture.Dispose();
                _worker.SetConcurrency(ScanSettings.ResolveRecognitionTarget());
                if (ingestError is null)
                    CleanupSpoolDirIfEmpty(spoolDir);
                if (!Processing) FlushRecognitionDiagnostics();
                Changed?.Invoke();
            }
        }
    }

    private async Task DeleteSheetAsync(string groupId, string batchId, string pageId, string linkedSubmissionId, CancellationToken cancel)
    {
        var localBatch = batchId.Length > 0 ? _queue.FindBatch(batchId, _server) : null;
        var resolvedGroupId = groupId.Length > 0 ? groupId : (localBatch?.GroupId ?? "");
        var localPages = localBatch is not null ? _queue.Pages(localBatch.Id) : new List<PageRow>();
        var targetPage = localPages.FirstOrDefault(p => p.CaptureId == pageId);
        var relatedIds = localBatch is not null && targetPage is not null
            ? localPages.Where(p => localBatch.CaptureMode == "duplex" ? p.Sequence == targetPage.Sequence : p.CaptureId == targetPage.CaptureId)
                .Select(p => p.CaptureId).Distinct().ToArray()
            : (pageId.Length > 0 ? new[] { pageId } : Array.Empty<string>());
        var relatedFaces = localPages.Where(p => relatedIds.Contains(p.CaptureId)).ToArray();

        // Check remote snapshot for linked_submission_id if not provided explicitly
        RemoteBatchData? remoteBatch = null;
        if (resolvedGroupId.Length > 0 && _remoteGroups.TryGetValue(resolvedGroupId, out var rgSnap) && batchId.Length > 0)
            rgSnap.Batches.TryGetValue(batchId, out remoteBatch);
        var subId = linkedSubmissionId;
        if (subId.Length == 0 && remoteBatch is not null)
        {
            subId = remoteBatch.Pages
                .Where(p => relatedIds.Contains(Text(p, "id")) || Text(p, "id") == pageId)
                .Select(p => Text(p, "linked_submission_id"))
                .FirstOrDefault(s => s.Length > 0) ?? "";
        }

        var isAdmitted = subId.Length > 0 || relatedFaces.Any(p => p.Admitted) || localBatch?.Status == "paired";
        if (isAdmitted)
        {
            if (!_online || _recoveryOnly || _revoked || _api?.LoggedIn != true)
                throw new InvalidOperationException("删除已入库答卷需要在线连接服务器。");
            if (resolvedGroupId.Length == 0)
                throw new InvalidOperationException("缺少题卡信息，无法删除已入库答卷。");
            if (subId.Length == 0)
            {
                await SyncGroupAsync(resolvedGroupId, force: true, targetScopeKey: OnlineWorkspace.PoolScopeKey(resolvedGroupId));
                if (_remoteGroups.TryGetValue(resolvedGroupId, out var refreshedSnap) && refreshedSnap.Batches.TryGetValue(batchId, out var rb2))
                {
                    subId = rb2.Pages
                        .Where(p => relatedIds.Contains(Text(p, "id")) || Text(p, "id") == pageId)
                        .Select(p => Text(p, "linked_submission_id"))
                        .FirstOrDefault(s => s.Length > 0) ?? "";
                }
            }
            if (subId.Length == 0)
                throw new InvalidOperationException("未定位到云端入库答卷编号，请刷新后重试。");
            await _api.Post($"scanner/groups/{resolvedGroupId}/submissions/delete", new
            {
                submission_ids = new[] { subId },
                reason = "操作员在扫描台删除记录重扫",
            }, cancel);
            if (localBatch is not null && relatedIds.Length > 0)
                _queue.DeletePages(localBatch.Id, relatedIds);
            try { await FetchProjectPackageAsync(_project); } catch { }
            try { await SyncGroupAsync(resolvedGroupId, force: true, targetScopeKey: OnlineWorkspace.PoolScopeKey(resolvedGroupId)); } catch { }
            return;
        }

        var hasRemote = relatedFaces.Any(p => p.CloudReceived) || remoteBatch is not null;
        if (hasRemote)
        {
            if (!_online || _recoveryOnly || _revoked || _api?.LoggedIn != true)
                throw new InvalidOperationException("删除已上传记录需要在线连接服务器。");
            var remoteIds = remoteBatch is not null
                ? remoteBatch.Pages.Where(p => !p.TryGetProperty("excluded", out var ex) || ex.ValueKind != JsonValueKind.True)
                    .Where(p => relatedIds.Contains(Text(p, "id")) || Text(p, "id") == pageId)
                    .Select(p => Text(p, "id")).Distinct().ToArray()
                : relatedIds;
            if (remoteIds.Length > 0 && batchId.Length > 0)
            {
                await _api.Post($"scanner/batches/{batchId}/exclude", new { page_ids = remoteIds, reason = "操作员在扫描台删除记录重扫" }, cancel);
            }
        }
        if (localBatch is not null && relatedIds.Length > 0)
        {
            _queue.DeletePages(localBatch.Id, relatedIds);
        }
        if (hasRemote && resolvedGroupId.Length > 0 && _online)
        {
            try { await SyncGroupAsync(resolvedGroupId, force: true, targetScopeKey: OnlineWorkspace.PoolScopeKey(resolvedGroupId)); } catch { }
        }
    }

    private async Task<object> ApplyDuplicateDefaultsAsync(JsonElement args)
    {
        if (Capturing || Stopping || Processing || _revoked || _batchJobTask is { IsCompleted: false })
            throw new InvalidOperationException("请等待当前扫描与识读完成后处理重复题卡。");
        var groupId = Text(args, "group_id");
        if (groupId.Length == 0) throw new ArgumentException("缺少题卡组编号。");
        var skipIds = args.TryGetProperty("skip_items", out var skEl) && skEl.ValueKind == JsonValueKind.Array
            ? skEl.EnumerateArray().Select(x => (BatchId: Text(x, "batch_id"), PageId: Text(x, "page_id"))).Where(x => x.BatchId.Length > 0).ToArray()
            : Array.Empty<(string BatchId, string PageId)>();
        var overwriteBatchIds = args.TryGetProperty("overwrite_batch_ids", out var ovEl) && ovEl.ValueKind == JsonValueKind.Array
            ? ovEl.EnumerateArray().Select(x => x.GetString() ?? "").Where(s => s.Length > 0).Distinct(StringComparer.Ordinal).ToArray()
            : Array.Empty<string>();

        int skippedRemoved = 0;
        foreach (var item in skipIds)
        {
            await DeleteSheetAsync(groupId, item.BatchId, item.PageId, "", _lifetime.Token);
            skippedRemoved++;
        }

        int overwritten = 0;
        if (overwriteBatchIds.Length > 0)
        {
            var ovArgs = JsonSerializer.SerializeToElement(new
            {
                group_id = groupId,
                scope_key = OnlineWorkspace.PoolScopeKey(groupId),
                batch_ids = overwriteBatchIds,
                confirm_invalidate_marks = false,
                reason = "首次扫描存在异常，按默认策略自动覆盖",
            });
            await ExecuteDuplicateOverwriteAsync(ovArgs);
            overwritten = overwriteBatchIds.Length;
        }
        else if (skippedRemoved > 0 && _online && !_recoveryOnly && !_revoked)
        {
            try { await SyncGroupAsync(groupId, force: true, targetScopeKey: OnlineWorkspace.PoolScopeKey(groupId)); } catch { }
        }

        Notify($"重复处理完成：已跳过并清理 {skippedRemoved} 张重复记录" + (overwritten > 0 ? $"，覆盖替换 {overwritten} 张异常记录" : "") + "。");
        Changed?.Invoke();
        return new { skipped_removed = skippedRemoved, overwritten };
    }

    internal async Task<string?> Capture(BatchRow batch,Func<Func<Image,Task>,Task> acquire,string side,bool resumeInScope=false)
    {
        var capture = _captureCancel ??= new CancellationTokenSource();
        _captureIssue=null;
        _captureFatalStopReason=null;
        _activeCapturePages.Clear();
        var collected=0;
        var count=0;
        string? capacityPause=null;
        var diagnosticScope=_diagnostics.ScopeFor(batch.ServerUrl);
        var expected=batch.Sides==2&&batch.CaptureMode=="duplex"?2:1;
        var session=batch;
        _diagnostics.Record(diagnosticScope,"capture_started");
        try
        {
            var freshUnit=resumeInScope&&CheckCapture(batch,resumeInScope:true);
            var splitSheets=IndependentCaptureUnits(batch)&&(!resumeInScope||batch.LocalGroupId.Length>0);
            await Task.Run(() => acquire(image=>
            {
                capture.Token.ThrowIfCancellationRequested();
                if(collected==expected&&IndependentCaptureUnits(batch))
                {
                    collected=0;
                    freshUnit=splitSheets;
                }
                if(freshUnit)
                {
                    session=batch.CopyForNextSheet();
                    session.Id=Guid.NewGuid().ToString();session.Status="open";session.Error="";session.LocalPairsJson="[]";
                    _queue.AddBatch(session);_queue.SaveDesktopBatch(session);
                    freshUnit=false;
                }
                var effectiveSettings = EffectiveSettings(session);
                var page=_queue.AddPage(session,side,image,deferInspection:true,jpegQuality:effectiveSettings.JpegQuality);
                _activeCapturePages.TryAdd(page.CaptureId,0);
                collected++;
                count++;
                if(count%25==0)_diagnostics.Record(diagnosticScope,"capture_progress",pages:count);
                EnqueueRecognition(session,page);
                if (count % expected == 0)
                {
                    RefreshCaptureCapacity();
                    if (CapacityPauseReason(side) is { } reason)
                    {
                        capacityPause = reason;
                        PauseCaptureForCapacity(capture, reason);
                        return Task.CompletedTask;
                    }
                }
                Notify("图像已保存在本机，后台识读中。");
                return Task.CompletedTask;
            }));
            if(count==0)_diagnostics.Record(diagnosticScope,"capture_failed","warning",pages:0,reason:"no_pages");
            else _diagnostics.Record(diagnosticScope,"capture_completed",pages:count);
            Notify(capacityPause is not null ? $"导入已暂停。{capacityPause}"
                : Processing?"进纸已结束，正在完成后台识读。":"采集完成，答卷已保存在本机。");
            return null;
        }
        catch(OperationCanceledException)
        {
            if (capacityPause is not null)
            {
                _diagnostics.Record(diagnosticScope,"capture_stopped",pages:count,reason:"queue_capacity");
                Notify($"导入已暂停。{capacityPause}");
                return null;
            }
            if(_captureFatalStopReason is { } fatalReason)
            {
                _diagnostics.Record(diagnosticScope,"capture_stopped","warning",pages:count,reason:"fatal_paper_error",detail:fatalReason);
                Notify($"因纸张致命错误已自动停止进纸：{fatalReason}");
                return null;
            }
            _diagnostics.Record(diagnosticScope,"capture_stopped",pages:count,reason:"cancelled");
            Notify("扫描已停止，已采集页面继续在后台识读。");return null;
        }
        catch(Exception error)when(error is not OutOfMemoryException)
        {
            _diagnostics.Record(diagnosticScope,"capture_failed","error",pages:count,reason:ScannerDiagnostics.CaptureFailure(error));
            _captureIssue=new CaptureIssue(batch.GroupId,ScopeKey(batch),error.Message);
            Notify(error.Message);
            return error.Message;
        }
        finally
        {
            try
            {
                if(collected>0&&collected<expected)_queue.MarkCaptureIncomplete(session.Id);
            }
            finally
            {
                _captureStopping=false;
                _captureCancel=null;
                capture.Dispose();
                _worker.SetConcurrency(ScanSettings.ResolveRecognitionTarget());
                if(!Processing)FlushRecognitionDiagnostics();
                Changed?.Invoke();
            }
        }
    }

    private async Task UploadRoom(BatchRow[] sheets)
    {
        try
        {
            await Tick(sheets);
            var first=sheets.FirstOrDefault();
            var gid=first?.GroupId??"";
            if(gid.Length>0&&_online&&!_recoveryOnly&&!_disposed)await SyncGroupAsync(gid,force:true,targetScopeKey:first is not null?OnlineWorkspace.ScopeKeyForLocal(first):"");
        }
        catch(Exception error)when(error is not OutOfMemoryException){Notify("上传暂停："+error.Message);}
    }

    private BatchRow[] RoomSheets(BatchRow scope)=>_queue.Batches(_server,scope.ProjectId,scope.GroupId).Where(b=>ScopeKey(b)==ScopeKey(scope)).ToArray();
    private async Task<object> ReviewRecognition(JsonElement args)
    {
        var server = _server;
        var project = _project;
        var batchId = Guid.Parse(Text(args,"batch_id")).ToString();
        var pageId = Guid.Parse(Text(args,"page_id"));
        var groupId = Guid.Parse(Text(args,"group_id")).ToString();
        var cloud = args.GetProperty("cloud").GetBoolean();
        var expected = args.GetProperty("before");
        var changes = args.GetProperty("changes");
        var reason = Text(args,"reason").Trim();
        if (Capturing || Processing || _revoked || !_online || _recoveryOnly || _api?.LoggedIn != true || _batchJobTask is { IsCompleted:false })
            throw new InvalidOperationException("请在本机连接服务器且当前扫描操作完成后核对。");
        if (reason.Length > 500) throw new ArgumentException("更正说明最多 500 字。");
        var username = Text(args,"username");
        var password = Text(args,"password");
        var useCredentials = username.Length > 0 && password.Length > 0;
        using var reviewer = useCredentials ? Api(server) : null;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
        timeout.CancelAfter(TimeSpan.FromMinutes(6));
        if (cloud)
        {
            if (!_remoteGroups.TryGetValue(groupId,out var snapshot) || !snapshot.Batches.TryGetValue(batchId,out var remote)
                || !remote.Pages.Any(p => Text(p,"id") == pageId.ToString()))
            {
                await SyncGroupAsync(groupId, force: true, targetScopeKey: OnlineWorkspace.PoolScopeKey(groupId));
                if (!_remoteGroups.TryGetValue(groupId,out snapshot) || !snapshot.Batches.TryGetValue(batchId,out remote)
                    || !remote.Pages.Any(p => Text(p,"id") == pageId.ToString()))
                    throw new InvalidOperationException("请刷新当前列表后核对云端页面。");
            }
            var body = changes.Deserialize<Dictionary<string,JsonElement>>()!;
            body["reason"] = JsonSerializer.SerializeToElement(reason);
            body["review_snapshot"] = expected;
            body["batch_id"] = JsonSerializer.SerializeToElement(batchId);
            body["group_id"] = JsonSerializer.SerializeToElement(groupId);
            if (useCredentials) await reviewer!.SubmitAdministratorReview(username,password,pageId,body,timeout.Token);
            else await _api!.Put($"pages/{pageId}",body,timeout.Token);
            if (_server == server && _project == project)
            {
                try { await FetchProjectPackageAsync(project); } catch { }
                try { await SyncGroupAsync(groupId,force:true,targetScopeKey:Text(args,"scope_key").Length>0?Text(args,"scope_key"):OnlineWorkspace.PoolScopeKey(groupId)); }
                catch (InvalidOperationException) { Notify("更正已保存，请连接服务器以刷新页面。"); }
            }
        }
        else
        {
            var batch = Batch(batchId);
            var page = _queue.Pages(batchId).Single(p => p.CaptureId == pageId.ToString());
            if (batch.ProjectId != project || batch.GroupId != groupId || page.Status is not ("pending" or "blocked")
                || batch.Status == "paired" || page.RecognitionJson == "{}")
                throw new InvalidOperationException("页面状态已变化，请刷新后核对。");
            var data = Json(page.RecognitionJson);
            bool known = data.TryGetProperty("absence_layout_known",out var knownValue) && knownValue.ValueKind == JsonValueKind.True;
            var before = new { candidate_number = data.GetProperty("candidate_number"), absent_mark = data.GetProperty("absent_mark"), selections = data.GetProperty("selections") };
            var visible = JsonSerializer.SerializeToElement(new { before.candidate_number, absent_mark = known ? before.absent_mark : (JsonElement?)null, before.selections });
            if (!JsonElement.DeepEquals(visible,expected)) throw new InvalidOperationException("识读结果已更新，请重新打开核对。");
            await EnsureGroupWritableOnlineAsync(groupId,batch);
            var reviewPayload = new {
                page_id=pageId,batch_id=batchId,group_id=groupId,template_id=batch.TemplateId,revision=batch.TemplateRevision,
                sha256=page.Sha256,side=page.Side,previous=Text(data,"recognition_review_id"),before,changes,reason
            };
            var receipt = useCredentials
                ? await reviewer!.SubmitAdministratorReview(username,password,null,reviewPayload,timeout.Token)
                : await _api!.Post("scanner/recognition-reviews",reviewPayload,timeout.Token);
            if (server != _server || project != _project || Capturing || Processing || _revoked || !_uploadGate.Wait(0))
                throw new InvalidOperationException("当前扫描状态已变化，请重新打开核对。");
            try
            {
                var result = data.Deserialize<Dictionary<string,JsonElement>>()!;
                foreach (var field in changes.EnumerateObject())
                {
                    if (field.Name == "selections")
                    {
                        var answers = before.selections.Deserialize<Dictionary<string,JsonElement>>()!;
                        foreach (var change in field.Value.EnumerateObject()) answers[change.Name] = change.Value;
                        result["selections"] = JsonSerializer.SerializeToElement(answers);
                    }
                    else if (field.Name is "candidate_number" or "absent_mark") result[field.Name] = field.Value;
                }
                if (changes.TryGetProperty("absent_mark",out _)) result["absence_layout_known"] = JsonSerializer.SerializeToElement(true);
                result["recognition_review_id"] = receipt.GetProperty("receipt");
                var quality = JsonSerializer.Deserialize<QualityReport>(page.QualityJson,JsonSerializerOptions.Web);
                var keepBlocked = page.Status == "blocked" && (quality?.Passed != true || !changes.TryGetProperty("candidate_number",out _));
                _queue.SaveCorrection(batch,page,JsonSerializer.Serialize(result),keepBlocked);
            }
            finally { _uploadGate.Release(); }
        }
        Changed?.Invoke();
        return new { saved = true };
    }

    private static bool HasManualReview(string manifest)
    {
        var data = Json(manifest);
        return data.TryGetProperty("operator_correction",out _) || data.TryGetProperty("recognition_review_id",out _);
    }

    private object CorrectAnswer(JsonElement args)
    {
        if(Capturing||_tickRunning||_revoked)throw new InvalidOperationException("当前无法编辑，请稍后再试。");
        var sheet=Batch(Text(args,"batch_id"));
        if(sheet.StatisticsSheet)throw new InvalidOperationException("统计答卷按扫描页匿名确认。");
        var page=_queue.Pages(sheet.Id).Single(p=>p.CaptureId==Text(args,"page_id")&&p.Side=="front");
        if(sheet.Status=="paired"||page.Status is "uploaded" or "excluded"||page.RecognitionJson=="{}"||
            sheet.Status=="frozen"&&(sheet.Error.StartsWith("同步被服务器拒绝")||sheet.Error.StartsWith("原图已送交")))
            throw new InvalidOperationException("此页请通过异常核查处理。");
        var group=_packages[sheet.ProjectId].GetProperty("groups").EnumerateArray().Single(g=>Text(g,"id")==sheet.GroupId);
        var number=Text(args,"candidate_number").Trim();
        var expectedLen=OnlineWorkspace.CandidateLength(sheet.TemplateJson);
        if(group.GetProperty("frozen").GetBoolean())throw new InvalidOperationException("题卡成绩已发布，请先发起成绩复核。");
        if(!OnlineWorkspace.ValidCandidateNumber(number,expectedLen))
            throw new InvalidOperationException(expectedLen>0?$"请填写 {expectedLen} 位数字准考证号。":"请核对准考证号的位数和数字。");
        var isDuplicate = group.GetProperty("confirmed_candidates").EnumerateArray().Any(n=>n.GetString()==number)||
            _queue.Batches(sheet.ServerUrl,group:sheet.GroupId,summaries:true).Any(b=>_queue.Pages(b.Id).Any(p=>p.Side=="front"&&p.Status!="excluded"&&p.CaptureId!=page.CaptureId&&Text(Json(p.RecognitionJson),"candidate_number")==number));
        var data=JsonSerializer.Deserialize<Dictionary<string,JsonElement>>(page.RecognitionJson)!;
        if(!data.ContainsKey("operator_correction"))data["operator_correction"]=JsonSerializer.SerializeToElement(new{original_number=data["candidate_number"],original_absent=data["absent_mark"]});
        data["candidate_number"]=JsonSerializer.SerializeToElement(number);
        data["absent_mark"]=JsonSerializer.SerializeToElement(args.GetProperty("absent").GetBoolean());
        data["absence_layout_known"]=JsonSerializer.SerializeToElement(true);
        data.Remove("anomaly_reasons");
        data.Remove("candidate_issue");
        data.Remove("unmatched_candidate");
        data.Remove("candidate_status");
        data.Remove("scanner_issue");
        if(isDuplicate)
        {
            var dupNode = JsonSerializer.SerializeToElement(new[] { $"准考证号 {number} 存在重复扫描（同科/同批已有答卷）" });
            data["anomaly_reasons"] = dupNode;
            data["candidate_issue"] = JsonSerializer.SerializeToElement(true);
            data["candidate_status"] = JsonSerializer.SerializeToElement("duplicate");
            data["scanner_issue"] = JsonSerializer.SerializeToElement($"准考证号 {number} 存在重复扫描（同科/同批已有答卷）");
            page.Error="已扫描此准考证号，请核对原图";
            _queue.SaveCorrection(sheet,page,JsonSerializer.Serialize(data),keepBlocked:true);
            Freeze(sheet,"已扫描此准考证号，请核对原图");
            Notify("更正已保存；检测到重复考号，可在队列中确认覆盖或直接上传纠错。");
        }
        else
        {
            _queue.SaveCorrection(sheet,page,JsonSerializer.Serialize(data));Notify("更正已保存在本机。");
        }
        return RoomReview(sheet);
    }

    private object RoomReview(BatchRow scope,bool single=false)
    {
        var rows=new List<object>();
        foreach(var sheet in single?new[]{scope}:RoomSheets(scope))
        {
            var pages=_queue.Pages(sheet.Id).Where(p=>p.Status!="excluded").ToDictionary(p=>p.CaptureId);
            void Add(IEnumerable<PageRow> answer)
            {
                var sides=answer.OrderByDescending(p=>p.Side=="front").ToArray();
                if(sides.Length==0)return;
                var front=sides.FirstOrDefault(p=>p.Side=="front");
                var read=Json(front?.RecognitionJson??"{}");
                bool? absent=read.TryGetProperty("absence_layout_known",out var known)&&known.ValueKind==JsonValueKind.True&&read.TryGetProperty("absent_mark",out var mark)&&mark.ValueKind is JsonValueKind.True or JsonValueKind.False?mark.GetBoolean():null;
                rows.Add(new{id=sides[0].CaptureId,batch_id=sheet.Id,candidate=Text(read,"candidate_number"),absent,status=sheet.Status,editable=!sheet.StatisticsSheet&&front is not null&&front.RecognitionJson!="{}"&&front.Status is "pending" or "blocked"&&sheet.Status!="paired",
                    sides=sides.Select(p=>new{id=p.CaptureId,side=p.Side,sequence=p.Sequence,status=p.Status,error=p.Error}).ToArray()});
            }
            foreach(var pair in Json(sheet.LocalPairsJson).EnumerateArray()){
                var answer=new List<PageRow>();
                foreach(var id in pair.GetProperty("pages").EnumerateArray())
                    if(pages.Remove(id.GetString()!,out var page))answer.Add(page);
                Add(answer);
            }
            foreach(var sequence in pages.Values.GroupBy(p=>p.Sequence))Add(sequence);
        }
        return rows;
    }

    private static string RoomKey(BatchRow sheet)=>string.Join(",",Json(sheet.RoomTagsJson).EnumerateArray().Select(tag=>Text(tag,"id")).OrderBy(id=>id));
    private static string ScopeKey(BatchRow sheet)=>sheet.LocalGroupId.Length>0?OnlineWorkspace.ScopeKeyForLocal(sheet):"batch:"+sheet.Id;
    public Task Tick()=>Tick(null);
    private async Task Tick(BatchRow[]? requested)
    {
        if (requested is null && !_disposed && _sessionOpen)
        {
            var previous = _captureCapacity;
            var error = _captureCapacityError;
            await Task.Run(() => RefreshCaptureCapacity()).ConfigureAwait(true);
            if (previous != _captureCapacity || error != _captureCapacityError) Changed?.Invoke();
        }
        if(_connecting||_tickRunning||_disposed||string.IsNullOrEmpty(_server)||requested is null&&!_sessionOpen)
        {
            if(requested is not null)throw new InvalidOperationException("同步尚未就绪，请稍后重试。");
            return;
        }
        _tickRunning=true;
        var uploadScope=requested is null?null:_diagnostics.ScopeFor(_server);
        int uploadedPages=0;
        _diagnostics.Record(uploadScope,"upload_started");
        try
        {
            var wasOnline=_online;
            if(_api?.LoggedIn!=true||!_online)
            {
                if(_recoveryOnly&&requested is null)return;
                _api??=Api(_server);using var timeout=CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);timeout.CancelAfter(TimeSpan.FromSeconds(6));
                try
                {
                    await _api.ConnectDevice(timeout.Token);
                    if(_diagnostics.ScopeFor(_server)?.DeviceId!=_api.RegisteredDeviceId)
                        _diagnostics.Select(_server,_api.RegisteredDeviceId);
                    _online=true;_revoked=false;_lastOnlineProbeAt=Environment.TickCount64;
                    if(!wasOnline){TriggerUpdateCheck();TriggerWebBuildCheck();_ = ReconcileOnReconnectAsync();}
                }
                catch(ApiException error)when(error.StatusCode==403){_revoked=true;_online=false;_captureCancel?.Cancel();if(requested is not null)throw;return;}
                catch(Exception error)when(error is not OutOfMemoryException){_online=false;if(requested is not null)throw new InvalidOperationException("暂时无法连接服务器，本地数据保留。",error);return;}
            }
            else if(requested is null&&!Capturing&&Environment.TickCount64-_lastOnlineProbeAt>=15_000)
            {
                using var probeTimeout=CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
                probeTimeout.CancelAfter(TimeSpan.FromSeconds(5));
                try
                {
                    var probeCatalog=await _api.Get("scanner/catalog",probeTimeout.Token);
                    Save(Path.Combine(_queue.Root,"workspaces",Partition,"catalog.json"),probeCatalog.GetRawText());
                    PruneStaleCatalogWorkspaces(probeCatalog);
                    _lastOnlineProbeAt=Environment.TickCount64;
                    if (Environment.TickCount64 - _lastUpdateCheckAt >= 60_000)
                        TriggerUpdateCheck();
                    if (Environment.TickCount64 - _lastWebBuildCheckAt >= 25_000)
                        TriggerWebBuildCheck();
                }
                catch(ApiException error)when(error.StatusCode==403){_revoked=true;_online=false;_captureCancel?.Cancel();_diagnostics.Record(_diagnostics.ScopeFor(_server),"connection_failed","warning",reason:"server_rejected");return;}
                catch(Exception error)when(!_lifetime.IsCancellationRequested){_online=false;_diagnostics.Record(_diagnostics.ScopeFor(_server),"connection_failed","warning",reason:ScannerDiagnostics.NetworkFailure(error,"offline"));return;}
            }
            if(requested is null)return;
            if(!await _uploadGate.WaitAsync(0,_lifetime.Token))throw new InvalidOperationException("上传通道正忙，请稍后重试。");
            try
            {
                var uploadThreads = ScanSettings.ResolveUploadThreads();
                using var uploadLimiter = new SemaphoreSlim(uploadThreads, uploadThreads);
                Notify($"正在并发提交题卡并核对入库回执（{uploadThreads} 线程）。");
                await Parallel.ForEachAsync(
                    requested,
                    new ParallelOptions { MaxDegreeOfParallelism = uploadThreads, CancellationToken = _lifetime.Token },
                    async (batch, ct) =>
                    {
                        var pages = _queue.Pages(batch.Id);
                        if (!pages.Any(p => p.Status == "pending" && p.RecognitionJson != "{}") && batch.Status != "local_paired") return;
                        try
                        {
                            if (await UploadReadyBatchAsync(_api, batch, pages, false, ct, () => Interlocked.Increment(ref uploadedPages), false, uploadLimiter))
                                Notify("批次已同步并由服务器确认。");
                        }
                        catch (ApiException error) when (error.StatusCode is 403 or 404 or 409 or 422)
                        {
                            if (error.StatusCode == 403) { _revoked = true; _captureCancel?.Cancel(); }
                            Freeze(batch, "同步被服务器拒绝：" + error.Message);
                            throw;
                        }
                        catch (Exception error) when (error is DirectStorageException or TransientUploadException || (error is ApiException apiErr && (apiErr.StatusCode == 429 || apiErr.StatusCode >= 500)))
                        {
                            Notify("部分页面上传暂时失败（已保留本地原图，可稍后重试）：" + error.Message);
                        }
                    });
                _diagnostics.Record(uploadScope,"upload_completed",pages:uploadedPages);
            }
            finally{_uploadGate.Release();}
        }
        catch(OperationCanceledException)when(_lifetime.IsCancellationRequested)
        {
            _diagnostics.Record(uploadScope,"upload_failed","warning",pages:uploadedPages,reason:"cancelled");
        }
        catch(Exception error)when(error is DirectStorageException or TransientUploadException || (error is ApiException apiErr && (apiErr.StatusCode == 429 || apiErr.StatusCode >= 500)))
        {
            _diagnostics.Record(uploadScope,"upload_failed","warning",pages:uploadedPages,reason:error is DirectStorageException ? "storage_error" : "transient_error");
            Notify("对象存储或服务端暂时繁忙，在线状态保持正常，本地队列已保留："+error.Message);
            if(requested is not null)throw;
        }
        catch(Exception error)when(error is not OutOfMemoryException)
        {
            _diagnostics.Record(uploadScope,"upload_failed","error",pages:uploadedPages,reason:ScannerDiagnostics.NetworkFailure(error,"upload_error"));
            _online=false;Notify("上传暂停，本地队列保留："+error.Message);if(requested is not null)throw;
        }
        finally
        {
            _diagnostics.SetOnline(_server,_online&&!_revoked?_api?.RegisteredDeviceId:null);
            _tickRunning=false;Changed?.Invoke();
        }
    }

    private async Task<bool> UploadReadyBatchAsync(ApiClient api,BatchRow batch,IReadOnlyList<PageRow> pages,bool normalOnly,CancellationToken cancel,Action uploadedPage,bool confirmOnly=false,SemaphoreSlim? uploadLimiter=null,bool overwriteExisting=false,string[]? overwriteCandidates=null,bool confirmInvalidateMarks=false,string? overwriteReason=null)
    {
        EnsureBatchCompleteForUpload(batch, pages);
        var registered=confirmOnly ? await api.Get($"scan-batches/{batch.Id}",cancel) : await api.RegisterBatch(batch,cancel);
        if(Text(registered,"status")!="paired")
        {
            if(confirmOnly && pages.Any(p=>p.Status!="excluded" && !p.CloudReceived))
                throw new InvalidOperationException("入库清单已变化，请核对剩余扫描面。");
            foreach(var page in pages.Where(p=>p.Status=="excluded"))
                await api.Post($"scanner/batches/{batch.Id}/exclude",new{page_ids=new[]{page.CaptureId},reason="操作员排除页面并保留本地原图"},cancel);

            var pendingPages = pages.Where(p => !p.CloudReceived && p.Status == "pending" && p.RecognitionJson != "{}").ToArray();
            Dictionary<string, JsonElement>? previousUploads = null;
            if (pendingPages.Any(p => p.LegacyJpeg && p.UploadSha256.Length == 0 && File.Exists(SheetPath(p))))
            {
                // A previous attempt may have sent the old JPEG before losing the server response.
                previousUploads = (await api.Get($"scan-batches/{batch.Id}/pages", cancel))
                    .EnumerateArray().ToDictionary(row => Text(row, "id"));
            }
            var uploadThreads = ScanSettings.ResolveUploadThreads();
            var transientFailures = new ConcurrentQueue<Exception>();
            await Parallel.ForEachAsync(
                pendingPages,
                new ParallelOptions { MaxDegreeOfParallelism = uploadThreads, CancellationToken = cancel },
                async (page, ct) =>
                {
                    if (uploadLimiter is not null) await uploadLimiter.WaitAsync(ct);
                    try
                    {
                        JsonElement? legacyRemote = null;
                        if (previousUploads is not null && page.LegacyJpeg && page.UploadSha256.Length == 0
                            && previousUploads.TryGetValue(page.CaptureId, out var remote))
                        {
                            legacyRemote = remote;
                        }
                        var sheet = await PrepareSheet(page, legacyRemote);
                        var accepted = await api.UploadProcessedSmart(page, _queue.Root, sheet, ScanSettings.DirectRosUpload, ct);
                        ApplyRemote(page, accepted);
                        uploadedPage();
                        if (!normalOnly) Notify();
                    }
                    catch (Exception ex) when (ex is DirectStorageException or TransientUploadException || (ex is ApiException apiEx && (apiEx.StatusCode == 429 || apiEx.StatusCode >= 500)))
                    {
                        // Keep page in pending retryable state and allow other healthy pages to finish.
                        transientFailures.Enqueue(ex);
                    }
                    finally
                    {
                        uploadLimiter?.Release();
                    }
                });

            if (transientFailures.TryPeek(out var firstTransient))
                throw firstTransient;

            if(batch.Status!="local_paired"||_queue.Pages(batch.Id).Any(p=>p.Status is not ("uploaded" or "excluded")))
                return false;
            object pairPayload = overwriteExisting
                ? new{
                    local_pairs=Json(batch.LocalPairsJson),
                    normal_only=false,
                    include_receipts=true,
                    overwrite_existing=true,
                    overwrite_candidates=overwriteCandidates,
                    confirm_invalidate_marks=confirmInvalidateMarks,
                    overwrite_reason=string.IsNullOrWhiteSpace(overwriteReason)?"扫描端重复扫描确认覆盖":overwriteReason
                }
                : new{local_pairs=Json(batch.LocalPairsJson),normal_only=normalOnly,include_receipts=true};
            var confirmed=await api.Post($"scan-batches/{batch.Id}/pair",pairPayload,cancel);
            if(Text(confirmed,"status")!="paired")return false;
            if(confirmed.TryGetProperty("admitted_page_ids",out var ids))
            {
                _queue.ApplyAdmissionReceipt(batch.Id,ids.EnumerateArray().Select(v=>v.GetString()!),
                    confirmed.GetProperty("excluded_page_ids").EnumerateArray().Select(v=>v.GetString()!),true);
                ReleaseRosImages(batch.Id,confirmed);
            }
            else await ReadClosedBatchReceipt(api,batch,cancel);
        }
        else
        {
            await ReadClosedBatchReceipt(api,batch,cancel);
        }
        return _queue.Pages(batch.Id).All(p=>p.Admitted || p.Status=="excluded");
    }

    private async Task ReadClosedBatchReceipt(ApiClient api,BatchRow batch,CancellationToken cancel)
    {
        var remote=await api.Get($"scan-batches/{batch.Id}/pages",cancel);
        var pages=remote.EnumerateArray().ToArray();
        var local=_queue.Pages(batch.Id).ToDictionary(p=>p.CaptureId);
        foreach(var page in pages)
            if(local.TryGetValue(Text(page,"id"),out var row))ApplyRemote(row,page);
        RecordPageAdmissions(batch.Id,pages,true);
    }

    private void RecordPageAdmissions(string batchId,IReadOnlyList<JsonElement> pages,bool paired)
    {
        var admitted=pages.Where(p=>!p.TryGetProperty("excluded",out var ex) || ex.ValueKind!=JsonValueKind.True)
            .Where(p=>p.TryGetProperty("admitted",out var flag) ? flag.ValueKind==JsonValueKind.True : paired || Text(p,"linked_submission_id").Length>0)
            .Select(p=>Text(p,"id"));
        var excluded=pages.Where(p=>p.TryGetProperty("excluded",out var ex) && ex.ValueKind==JsonValueKind.True).Select(p=>Text(p,"id"));
        _queue.ApplyAdmissionReceipt(batchId,admitted,excluded,paired);
        if (paired)
        {
            var receipts = pages.Where(p => p.TryGetProperty("ros_scan_only",out var flag) && flag.ValueKind==JsonValueKind.True
                && p.TryGetProperty("admitted",out var admittedFlag) && admittedFlag.ValueKind==JsonValueKind.True
                && Text(p,"status")=="recognized")
                .ToDictionary(p => Text(p,"id"), p => Text(p,"normalized_sha256"));
            _queue.ReleaseConfirmedRosImages(batchId,receipts);
        }
    }

    private void ReleaseRosImages(string batchId, JsonElement receipt)
    {
        if (!receipt.TryGetProperty("ros_admitted_sha256", out var hashes) || hashes.ValueKind != JsonValueKind.Object) return;
        _queue.ReleaseConfirmedRosImages(batchId,hashes.EnumerateObject()
            .Where(item => item.Value.ValueKind == JsonValueKind.String)
            .ToDictionary(item => item.Name,item => item.Value.GetString()!));
    }

    private string SheetPath(PageRow page) => Path.Combine(_queue.Root, "processed", page.CaptureId, "sheet.jpg");

    private async Task<JsonElement> PrepareSheet(PageRow page, JsonElement? legacyRemote)
    {
        var normalized = Json(page.RecognitionJson).GetProperty("normalized_sha256").GetString()
            ?? throw new InvalidDataException("缺少本地校正图校验值。");
        string expected = page.UploadSha256;
        if (expected.Length > 0 && page.UploadNormalizedSha256 != normalized)
            throw new InvalidDataException("校正图已变更，请核对已准备上传的答卷。");
        if (legacyRemote is JsonElement remote)
        {
            if (Text(remote, "upload_format") != "jpeg-sheet-1" || Text(remote, "sha256") != page.Sha256 ||
                Text(remote, "batch_id") != page.BatchId || Text(remote, "side") != page.Side ||
                remote.GetProperty("sequence").GetInt32() != page.Sequence)
                throw new InvalidDataException("服务器中的页面与本地记录不一致，请核查批次。");
            expected = Text(remote, "normalized_sha256");
            if (expected.Length != 64) throw new InvalidDataException("服务器缺少已接收 JPEG 的校验值。");
        }
        if (expected.Length > 0 && File.Exists(SheetPath(page)))
        {
            using var file = File.OpenRead(SheetPath(page));
            var hash = Convert.ToHexString(await SHA256.HashDataAsync(file, _lifetime.Token)).ToLowerInvariant();
            if (hash == expected)
            {
                if (page.UploadSha256.Length == 0) _queue.PinUpload(page, normalized, hash);
                return JsonSerializer.SerializeToElement(new { sha256 = hash });
            }
        }
        var sheet = await _worker.PrepareUpload(page, _lifetime.Token);
        var jpeg = Text(sheet, "sha256");
        if (sheet.GetProperty("quality").GetInt32() != page.JpegQuality || jpeg.Length != 64 ||
            (expected.Length > 0 && jpeg != expected))
            throw new InvalidDataException("生成的 JPEG 与本页已固定的上传设置或校验值不一致。");
        _queue.PinUpload(page, normalized, jpeg);
        return sheet;
    }

    private void ApplyRemote(PageRow page,JsonElement remote)
    {
        if(remote.TryGetProperty("excluded",out var excluded)&&excluded.ValueKind==JsonValueKind.True){_queue.PageExcluded(page.CaptureId);return;}
        var review=remote.TryGetProperty("cloud_review_pending",out var pending)&&pending.ValueKind==JsonValueKind.True;
        var status=Text(remote,"status");
        if(status=="quarantined"||(review&&status=="received"))
        {
            if(!page.Admitted)_queue.PageReceived(page.CaptureId,true);
            return;
        }
        if(status is not ("recognized" or "needs_review"))
        {
            if(!page.Admitted)_queue.PageReceived(page.CaptureId,review || status is "exception" or "error");
            return;
        }
        var data=JsonSerializer.Deserialize<Dictionary<string,JsonElement>>(page.RecognitionJson)??new Dictionary<string,JsonElement>();
        foreach(var key in new[]{"candidate_number","selections","absent_mark","anomaly_flags","scanner_anomalies","unmatched_candidate","identity_review","exception_reason"})
            if(remote.TryGetProperty(key,out var value))data[key]=value.Clone();
        if(!data.ContainsKey("cuts"))data["cuts"]=Json("[]");
        _queue.SaveReceivedRecognition(page.CaptureId,JsonSerializer.Serialize(data));
    }

    private static void EnsureBatchCompleteForUpload(BatchRow batch, IReadOnlyList<PageRow> pages)
    {
        var active = pages.Where(p => p.Status != "excluded").ToArray();
        var fronts = active.Where(p => p.Side == "front").ToArray();
        var backs = active.Where(p => p.Side == "back").ToArray();
        if (batch.Sides == 1)
        {
            if (fronts.Length == 0 || backs.Length > 0)
                throw new InvalidOperationException("单面题卡页面不完整，不允许上传，请排除后重扫。");
            return;
        }
        if (fronts.Length == 0 || fronts.Length != backs.Length)
            throw new InvalidOperationException("双面题卡页面不完整（缺正面或背面），不允许上传云端，请排除后重扫整张题卡。");
        if (batch.CaptureMode == "duplex")
        {
            var backSeqs = backs.Select(b => b.Sequence).ToHashSet();
            if (fronts.Any(f => !backSeqs.Contains(f.Sequence)))
                throw new InvalidOperationException("双面题卡正反页序号不完整，不允许上传云端，请排除后重扫整张题卡。");
        }
    }

    private static PageRow[] ResolveCompleteSheetPagesForReview(
        BatchRow batch,
        IReadOnlyList<PageRow> allBatchPages,
        IReadOnlyList<PageRow> selectedPages,
        RemoteGroupSnapshot? remoteSnap)
    {
        var activeAll = allBatchPages.Where(p => p.Status != "excluded").ToArray();
        var activeSelected = selectedPages.Where(p => p.Status != "excluded").ToArray();
        if (activeSelected.Length == 0)
            throw new InvalidOperationException("已排除页不送人工核查。");

        var sheetPages = new List<PageRow>();
        if (batch.Sides == 1)
        {
            var fronts = activeSelected.Where(p => p.Side == "front").ToArray();
            if (fronts.Length == 0)
                throw new InvalidOperationException("题卡缺少正面图像，页面不完整不允许上传，请排除后重扫。");
            sheetPages.AddRange(fronts);
        }
        else
        {
            // Expand to full front+back sheets so double-sided cards are never uploaded half-scanned.
            var activeFronts = activeAll.Where(p => p.Side == "front").OrderBy(p => p.Sequence).ToList();
            var activeBacks = activeAll.Where(p => p.Side == "back").OrderBy(p => p.Sequence).ToList();
            if (batch.CaptureMode == "separate" && batch.BackOrder == "reverse")
                activeBacks.Reverse();

            var seenIds = new HashSet<string>(StringComparer.Ordinal);
            if (batch.CaptureMode == "separate")
            {
                var len = Math.Max(activeFronts.Count, activeBacks.Count);
                for (var i = 0; i < len; i++)
                {
                    var f = i < activeFronts.Count ? activeFronts[i] : null;
                    var b = i < activeBacks.Count ? activeBacks[i] : null;
                    var touched = (f is not null && activeSelected.Any(s => s.CaptureId == f.CaptureId))
                        || (b is not null && activeSelected.Any(s => s.CaptureId == b.CaptureId));
                    if (!touched) continue;
                    if (f is null || b is null)
                        throw new InvalidOperationException("双面题卡页面不完整（缺正面或背面），不允许上传云端，请排除后重扫整张题卡。");
                    if (seenIds.Add(f.CaptureId)) sheetPages.Add(f);
                    if (seenIds.Add(b.CaptureId)) sheetPages.Add(b);
                }
            }
            else
            {
                var seqs = activeSelected.Select(p => p.Sequence).Distinct().ToArray();
                foreach (var seq in seqs)
                {
                    var f = activeFronts.FirstOrDefault(p => p.Sequence == seq);
                    var b = activeBacks.FirstOrDefault(p => p.Sequence == seq);
                    if (f is null || b is null)
                        throw new InvalidOperationException("双面题卡页面不完整（缺正面或背面），不允许上传云端，请排除后重扫整张题卡。");
                    if (seenIds.Add(f.CaptureId)) sheetPages.Add(f);
                    if (seenIds.Add(b.CaptureId)) sheetPages.Add(b);
                }
            }
        }

        if (sheetPages.Count == 0)
            throw new InvalidOperationException("题卡页面不完整，不允许上传云端，请排除后重扫。");

        var remoteSyncedIds = remoteSnap is not null && remoteSnap.Batches.TryGetValue(batch.Id, out var synced)
            ? synced.Pages.Select(rp => Text(rp, "id")).ToHashSet(StringComparer.Ordinal)
            : new HashSet<string>(StringComparer.Ordinal);

        // Verify every face of the sheet is either already on server or has a readable local original file.
        foreach (var p in sheetPages)
        {
            var alreadyRemote = p.CloudReceived || p.Status == "uploaded" || remoteSyncedIds.Contains(p.CaptureId);
            if (!alreadyRemote && !File.Exists(p.Path))
                throw new InvalidOperationException("题卡存在缺失原图的页面，不允许上传云端，请排除后重扫整张题卡。");
        }

        var toUpload = sheetPages
            .Where(p => !p.CloudReceived && p.Status != "uploaded" && !remoteSyncedIds.Contains(p.CaptureId))
            .ToArray();
        if (toUpload.Length == 0)
            throw new InvalidOperationException("该纸张页面已上传服务器。");
        return toUpload;
    }

    private (string? ErrorSummary, string? CompactRecognition) BuildPageScannerReport(BatchRow batch, PageRow page)
    {
        var reasons = new List<string>();
        if (!string.IsNullOrWhiteSpace(page.Error)) reasons.Add(page.Error.Trim());
        if (reasons.Count == 0 && page.Side == "front" && !string.IsNullOrWhiteSpace(batch.Error)
            && !batch.Error.StartsWith("原图已送交", StringComparison.Ordinal))
        {
            reasons.Add(batch.Error.Trim());
        }

        string? compactJson = null;
        if (!string.IsNullOrWhiteSpace(page.RecognitionJson) && page.RecognitionJson != "{}")
        {
            try
            {
                using var doc = JsonDocument.Parse(page.RecognitionJson);
                var root = doc.RootElement;
                if (root.ValueKind == JsonValueKind.Object)
                {
                    var cand = Text(root, "candidate_number");
                    if (page.Side == "front" && !batch.StatisticsSheet)
                    {
                        var issue = CandidateIssue(batch, cand);
                        if (!string.IsNullOrWhiteSpace(issue) && !reasons.Contains(issue))
                            reasons.Add(issue);
                        else if (cand.Length > 0 && !cand.Contains('?') && _packages.TryGetValue(batch.ProjectId, out var pkg)
                                 && pkg.TryGetProperty("groups", out var groupsEl))
                        {
                            var grp = groupsEl.EnumerateArray().FirstOrDefault(g => Text(g, "id") == batch.GroupId);
                            if (grp.ValueKind == JsonValueKind.Object)
                            {
                                var dir = OnlineWorkspace.ReadRoster(grp);
                                if (dir.Count > 0 && !dir.ContainsKey(cand))
                                    reasons.Add($"准考证号 {cand} 未在全校学生库中匹配到");
                                else if (grp.TryGetProperty("confirmed_candidates", out var conf)
                                         && conf.ValueKind == JsonValueKind.Array
                                         && conf.EnumerateArray().Any(x => x.GetString() == cand))
                                    reasons.Add($"准考证号 {cand} 与云端已入库答卷重复（疑似重扫或他人误涂易名登记）");
                            }
                        }
                    }

                    var payload = new Dictionary<string, JsonElement>();
                    if (root.TryGetProperty("candidate_number", out var cEl)) payload["candidate_number"] = cEl.Clone();
                    if (root.TryGetProperty("absent_mark", out var aEl)) payload["absent_mark"] = aEl.Clone();
                    if (root.TryGetProperty("selections", out var sEl)) payload["selections"] = sEl.Clone();
                    if (reasons.Count > 0) payload["error"] = JsonSerializer.SerializeToElement(string.Join("；", reasons));
                    compactJson = JsonSerializer.Serialize(payload);
                }
            }
            catch { }
        }

        var summary = reasons.Count > 0 ? string.Join("；", reasons.Distinct()) : null;
        return (summary, compactJson);
    }

    private async Task SendPagesForReviewAsync(BatchRow batch,IReadOnlyList<PageRow> pages,CancellationToken cancel)
    {
        var api=_api;
        if(Capturing||!_online||api is not {LoggedIn:true}||_revoked)
            throw new InvalidOperationException("请停止采集并连接服务器。");
        if(batch.Status=="paired"||pages.Any(p=>p.CloudReceived || p.Status is "excluded" or "uploaded"))
            throw new InvalidOperationException("已确认或已排除的页面不能上传待处理。");
        // Final completeness guard: never upload half of a double-sided sheet.
        if (batch.Sides == 2)
        {
            var allActive = _queue.Pages(batch.Id).Where(p => p.Status != "excluded").ToArray();
            var fronts = allActive.Count(p => p.Side == "front");
            var backs = allActive.Count(p => p.Side == "back");
            if (fronts == 0 || backs == 0 || fronts != backs)
                throw new InvalidOperationException("双面题卡页面不完整（缺正面或背面），不允许上传云端，请排除后重扫整张题卡。");
        }
        if(!await _uploadGate.WaitAsync(0,cancel))throw new InvalidOperationException("正在上传同步，请稍后操作。");
        try
        {
            await api.RegisterBatch(batch,cancel);
            var submitted=false;
            foreach(var page in pages)
            {
                var (errSummary, recSnapshot) = BuildPageScannerReport(batch, page);
                var receipt=await api.Upload(page,cancel,pendingReview:true,scannerError:errSummary,scannerRecognition:recSnapshot);
                if(Text(receipt,"id")!=page.CaptureId)throw new InvalidDataException("云端回执与扫描面不一致。");
                _queue.PageReceived(page.CaptureId,true);
                if(!submitted)
                {
                    Freeze(batch,"原图与诊断信息已送交云端工作台核查，处理后刷新服务端状态。");
                    submitted=true;
                }
            }
        }
        finally{_uploadGate.Release();Changed?.Invoke();}
    }
    private async Task RefreshBatch(BatchRow batch)
    {
        if(_api?.LoggedIn!=true)throw new InvalidOperationException("请先连接服务器。");
        var remote=await _api.Get($"scan-batches/{batch.Id}",_lifetime.Token);
        if(Text(remote,"status")=="paired"){await ReadClosedBatchReceipt(_api,batch,_lifetime.Token);return;}
        if(remote.TryGetProperty("group_frozen",out var frozen)&&frozen.GetBoolean())throw new InvalidOperationException("成绩已发布。如需补扫，请联系系统管理员或管理教师，在管理后台打开该题卡的「成绩」，点击「发起成绩复核」。");
        if(Text(remote,"status")=="frozen")throw new InvalidOperationException("服务端批次仍被冻结，请先完成核查。");
        var pages=_queue.Pages(batch.Id).ToDictionary(p=>p.CaptureId);
        foreach(var page in (await _api.Get($"scan-batches/{batch.Id}/pages",_lifetime.Token)).EnumerateArray())if(pages.TryGetValue(Text(page,"id"),out var local))ApplyRemote(local,page);
        if(_queue.Pages(batch.Id).Any(p=>p.Status=="blocked"))throw new InvalidOperationException("仍有本地异常页面，请核查或排除后重扫。");
        _queue.BatchStatus(batch.Id,"open");Notify("批次状态已更新。");
    }

    private async Task<object> Preview(string batchId,string pageId,string questionId)
    {
        var page=_queue.Pages(Batch(batchId).Id).First(p=>p.CaptureId==pageId);byte[]? content=null;
        if (!File.Exists(page.Path) && page.Admitted && _api is { } api)
            return await api.CloudPagePreview(Guid.Parse(batchId),Guid.Parse(pageId),true,_lifetime.Token);
        if(questionId.Length>0&&Guid.TryParse(questionId,out _)&&page.RecognitionJson!="{}")
        {
            var entries=Json(page.RecognitionJson).GetProperty("cuts").EnumerateArray().Where(e=>Text(e,"question_id")==questionId).ToArray();
            if(entries.Length==0)throw new InvalidOperationException("本页没有该题的本地切题图。");
            using var archive=System.IO.Compression.ZipFile.OpenRead(Path.Combine(_queue.Root,"processed",pageId,"cuts.zip"));var pieces=new List<Bitmap>();
            try
            {
                foreach(var entry in entries)
                {
                    using var input=archive.GetEntry(Text(entry,"entry"))!.Open();using var original=Image.FromStream(input);pieces.Add(new Bitmap(original));
                }
                using var merged=new Bitmap(pieces.Max(p=>p.Width),pieces.Sum(p=>p.Height)+12*(pieces.Count-1));
                using(var graphics=Graphics.FromImage(merged)){graphics.Clear(Color.White);var top=0;foreach(var piece in pieces){graphics.DrawImageUnscaled(piece,0,top);top+=piece.Height+12;}}
                using var output=new MemoryStream();merged.Save(output,ImageFormat.Png);content=output.ToArray();
            }
            finally{foreach(var piece in pieces)piece.Dispose();}
        }
        using Stream stream=content is null?File.OpenRead(page.Path):new MemoryStream(content);using var image=Image.FromStream(stream);
        var scale=Math.Min(1,1000d/Math.Max(image.Width,image.Height));using var thumbnail=new Bitmap(Math.Max(1,(int)(image.Width*scale)),Math.Max(1,(int)(image.Height*scale)));using(var graphics=Graphics.FromImage(thumbnail))graphics.DrawImage(image,0,0,thumbnail.Width,thumbnail.Height);
        using var buffer=new MemoryStream();thumbnail.Save(buffer,ImageFormat.Jpeg);return new{url="data:image/jpeg;base64,"+Convert.ToBase64String(buffer.ToArray())};
    }
    private UpdateSnapshot SnapshotUpdateState(){lock(_updateLock)return _updateState;}

    private Task? CancelUpdateTask()
    {
        CancellationTokenSource? cancellation;
        Task? running;
        lock (_updateLock)
        {
            _updateEpoch++;
            cancellation = _updateCts;
            _updateCts = null;
            running = _updateTask;
            _updateTask = null;
            _updateState = ClientUpdate.Initial(_clientVariant, _clientVersion);
        }
        cancellation?.Cancel();
        cancellation?.Dispose();
        return running;
    }

    private bool WebUpdateAvailable =>
        _online && _loadedWebBuild.Length > 0 && _latestWebBuild.Length > 0 &&
        !string.Equals(_loadedWebBuild, _latestWebBuild, StringComparison.Ordinal);

    public void MarkWebBuildLoaded()
    {
        if (_latestWebBuild.Length > 0)
        {
            _loadedWebBuild = _latestWebBuild;
            Changed?.Invoke();
        }
        else
        {
            TriggerWebBuildCheck();
        }
    }

    private void TriggerWebBuildCheck()
    {
        var api = _api;
        var server = _server;
        if (!_online || _revoked || api is null || server.Length == 0 || _disposed) return;
        if (Interlocked.CompareExchange(ref _checkingWebBuild, 1, 0) != 0) return;
        _lastWebBuildCheckAt = Environment.TickCount64;
        _ = Task.Run(async () =>
        {
            try
            {
                using var cts = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
                cts.CancelAfter(TimeSpan.FromSeconds(6));
                var info = await api.FetchSystemBuildAsync(cts.Token);
                if (info is null || _disposed || server != _server) return;
                var fp = info.Fingerprint;
                if (fp.Length == 0) return;
                var changed = false;
                if (_loadedWebBuild.Length == 0)
                {
                    _loadedWebBuild = fp;
                }
                if (!string.Equals(_latestWebBuild, fp, StringComparison.Ordinal))
                {
                    _latestWebBuild = fp;
                    _latestWebBuildNumber = info.BuildNumber;
                    changed = true;
                }
                if (changed) Changed?.Invoke();
            }
            catch { }
            finally
            {
                Interlocked.Exchange(ref _checkingWebBuild, 0);
            }
        });
    }

    private object TriggerUpdateCheck()
    {
        UpdateSnapshot snapshot;
        lock (_updateLock)
        {
            if (_disposed || _lifetime.IsCancellationRequested || !_sessionOpen || !_online || _api is not { LoggedIn: true } api)
                return new { started = false, coalesced = false, offline = true };

            if (_updateTask is { IsCompleted: false })
                return new { started = false, coalesced = true, offline = false };

            var epoch = ++_updateEpoch;
            _lastUpdateCheckAt = Environment.TickCount64;
            var server = _server;
            _updateCts?.Dispose();
            _updateCts = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
            var cancel = _updateCts.Token;
            _updateState = _updateState with { Status = "checking", Error = "" };
            snapshot = _updateState;
            _updateTask = Task.Run(() => RunUpdateCheckAsync(epoch, server, api, cancel));
        }
        Changed?.Invoke();
        return new { started = true, coalesced = false, offline = false, client_update = snapshot };
    }

    private async Task RunUpdateCheckAsync(long epoch, string server, ApiClient api, CancellationToken cancel)
    {
        var status = "error";
        var available = false;
        string? latest = null;
        var comparison = "unconfirmed";
        var detail = "暂时无法获取版本信息，请稍后重试。";
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
            timeout.CancelAfter(TimeSpan.FromSeconds(5));
            var response = await api.GetScannerRelease(_clientVariant, timeout.Token);
            if (response.Body is { ValueKind: JsonValueKind.Object } body &&
                Text(body, "variant") == _clientVariant &&
                body.TryGetProperty("available", out var flag) &&
                flag.ValueKind is JsonValueKind.True or JsonValueKind.False)
            {
                status = "checked";
                available = flag.GetBoolean();
                if (available && body.TryGetProperty("version", out var version) && version.ValueKind == JsonValueKind.String)
                    latest = version.GetString()?.Trim();
                (comparison, detail) = ClientUpdate.CompareVersions(_clientVersion, available, latest);
            }
            else if (response.StatusCode is 404 or 405 or 501)
            {
                status = "unsupported";
                detail = "当前服务器暂不支持版本检查。";
            }
        }
        catch (OperationCanceledException) when (!cancel.IsCancellationRequested)
        {
            detail = "检查更新超时，请稍后重试。";
        }
        catch (Exception error) when (error is not OutOfMemoryException)
        {
            if (cancel.IsCancellationRequested) return;
        }

        lock (_updateLock)
        {
            if (_disposed || epoch != _updateEpoch || cancel.IsCancellationRequested ||
                server != _server || !ReferenceEquals(_api, api)) return;
            _updateState = _updateState with
            {
                Status = status, Available = available, LatestVersion = latest,
                Comparison = comparison, CheckedAt = DateTimeOffset.UtcNow.ToString("O"), Error = detail
            };
        }
        if (!cancel.IsCancellationRequested) Changed?.Invoke();
    }

    internal ScannerExitStatus GetExitStatus()
    {
        var job = SnapshotBatchJob();
        var pages = _queue.ExitPageCounts();
        return new ScannerExitStatus(
            Uploading: Volatile.Read(ref _activeUploadRequests) > 0 || _uploadGate.CurrentCount == 0 ||
                _roomUploadTask is { IsCompleted: false } || job is { Running: true, Operation: "uploadNormal" },
            Capturing: Capturing,
            Processing: Processing,
            Working: Volatile.Read(ref _activeRequests) > 0 || _batchJobTask is { IsCompleted: false },
            UnuploadedPages: pages.Unuploaded,
            UnconfirmedPages: pages.Unconfirmed);
    }

    internal async Task<ScannerExitStatus?> TryClose(bool keepPending)
    {
        var status = GetExitStatus();
        if (status.IsBusy || (!keepPending && status.HasPending)) return status;
        await Close();
        return null;
    }

    public async Task Close()
    {
        lock(_batchJobLock)
        {
            _batchJobCts?.Cancel();_batchJobCts?.Dispose();_batchJobCts=null;
        }
        var updateTask=CancelUpdateTask();
        _captureCancel?.Cancel();if(_capture is not null)await _capture;_lifetime.Cancel();_recognitionJobs.Writer.TryComplete();await _recognitionTask;
        _diagnostics.Stop();
        if(updateTask is not null)await Task.WhenAny(updateTask,Task.Delay(500));
        if(_batchJobTask is {IsCompleted:false})await Task.WhenAny(_batchJobTask,Task.Delay(500));
        while(_tickRunning)await Task.Delay(50);
        await Task.WhenAny(_diagnostics.DrainLocalWrites(),Task.Delay(500));
        Dispose();
    }
    public void Dispose(){if(_disposed)return;_disposed=true;_diagnostics.Stop();CancelUpdateTask();lock(_batchJobLock){_batchJobCts?.Cancel();_batchJobCts?.Dispose();_batchJobCts=null;}_lifetime.Cancel();_deviceHost.Dispose();_worker.Dispose();_api?.Dispose();_lifetime.Dispose();_uploadGate.Dispose();}

    private void ResetOnlineSessionState(bool resetRecovery)
    {
        Interlocked.Increment(ref _projectEpoch);
        _remoteGroups.Clear();
        _deletedServerBatches.Clear();
        _lastOnlineProbeAt=0;
        if(resetRecovery)_recoveryOnly=false;
        lock(_batchJobLock)
        {
            _batchJobCts?.Cancel();_batchJobCts?.Dispose();_batchJobCts=null;
            _batchJob=null;
        }
    }

    private void ReconcileLocalBatchesWithPackage(string projectId,JsonElement data)
    {
        if(!data.TryGetProperty("groups",out var groupsEl)||groupsEl.ValueKind!=JsonValueKind.Array)return;
        var groups=groupsEl.EnumerateArray().ToArray();
        foreach(var batch in _queue.Batches(_server,projectId))
        {
            var group=groups.FirstOrDefault(g=>Text(g,"id")==batch.GroupId);
            if(group.ValueKind==JsonValueKind.Undefined)continue;
            var tpl=group.TryGetProperty("template",out var tEl)?tEl:default;
            if(tpl.ValueKind!=JsonValueKind.Object)continue;
            if(Text(tpl,"id")!=batch.TemplateId||tpl.GetProperty("revision").GetInt32()!=batch.TemplateRevision)continue;
            var remoteHash=Text(group,"config_sha256");
            if(batch.ConfigSha256.Length>0&&remoteHash.Length>0&&batch.ConfigSha256!=remoteHash)continue;
            if(RefreshBatchStatisticsMode(batch,group))_queue.UpdateBatchStatisticsMode(batch);
            // Preserve the batch's original layout and capture UUIDs; refresh only recognition mode and roster metadata.
            if(group.TryGetProperty("roster",out _) && batch.RosterMode!=Text(group,"roster_mode"))
                _queue.UpdateBatchRosterMode(batch.Id,Text(group,"roster_mode"));
        }
    }

    private async Task<JsonElement?> FetchProjectPackageAsync(string projectId)
    {
        var api=_api;
        if(!_online||api is not {LoggedIn:true}||_revoked)throw new InvalidOperationException("请先连接服务器。");
        var epoch=Interlocked.Read(ref _projectEpoch);
        var server=_server;
        using var timeout=CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
        timeout.CancelAfter(TimeSpan.FromSeconds(12));
        JsonElement data;
        try
        {
            data=await api.Get($"scanner/projects/{projectId}/package?capability=external-sheet-1,statistics-sheet-1,statistics-external-1,recognition-review-1",timeout.Token);
        }
        catch(ApiException error)when(error.StatusCode==403)
        {
            _revoked=true;_online=false;_captureCancel?.Cancel();
            throw new InvalidOperationException("设备授权已停用，请先核查授权状态。");
        }
        catch(ApiException error)when(error.StatusCode==404)
        {
            if(!_disposed&&epoch==Interlocked.Read(ref _projectEpoch)&&server==_server&&_project==projectId){_project="";SaveSettings();}
            throw new InvalidOperationException("该项目在服务器上已不存在或已删除，本地未上传记录已保留在待恢复区。");
        }
        catch(ApiException error)when(error.StatusCode==409)
        {
            throw new InvalidOperationException(error.Message);
        }
        catch(Exception error)when(error is not OutOfMemoryException)
        {
            _online=false;
            throw new InvalidOperationException("无法连接服务器获取最新项目配置，请检查网络后重试。",error);
        }
        if(_disposed||epoch!=Interlocked.Read(ref _projectEpoch)||server!=_server||!ReferenceEquals(_api,api))return null;
        var packageFields=JsonSerializer.Deserialize<Dictionary<string,JsonElement>>(data.GetRawText())!;
        packageFields["downloaded_at"]=JsonSerializer.SerializeToElement(DateTimeOffset.UtcNow.ToString("O"));
        data=JsonSerializer.SerializeToElement(packageFields);
        Save(ProjectPath(projectId),data.GetRawText());
        _packages[projectId]=data;
        _lastOnlineProbeAt=Environment.TickCount64;
        ReconcileLocalBatchesWithPackage(projectId,data);
        return data;
    }

    private async Task SyncGroupAsync(string groupId,bool force,string? targetScopeKey=null)
    {
        var api=_api;
        if(!_online||api is not {LoggedIn:true}||_revoked||_recoveryOnly)
        {
            if(force)throw new InvalidOperationException("当前未在线连接，无法刷新服务端记录。");
            return;
        }
        _remoteGroups.TryGetValue(groupId,out var prior);
        var isPoolTarget = OnlineWorkspace.IsPoolScope(targetScopeKey, groupId);
        if(!force&&prior is not null&&Environment.TickCount64-prior.SyncedAtTick<3000)
        {
            if(string.IsNullOrEmpty(targetScopeKey)||prior.Batches.Values.Where(b=>isPoolTarget||OnlineWorkspace.ScopeKeyForRemote(b.Batch)==targetScopeKey).All(b=>b.Pages.Count>0||IntCount(b.Batch,"received_pages")==0))
                return;
        }
        var epoch=Interlocked.Read(ref _projectEpoch);
        var server=_server;
        using var timeout=CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
        timeout.CancelAfter(TimeSpan.FromSeconds(10));
        try
        {
            var list=await api.Get($"scan-batches?group_id={Uri.EscapeDataString(groupId)}&include_receipts=true",timeout.Token);
            if(_disposed||epoch!=Interlocked.Read(ref _projectEpoch)||server!=_server||!ReferenceEquals(_api,api))return;
            timeout.CancelAfter(Timeout.InfiniteTimeSpan);
            var batches=new Dictionary<string,RemoteBatchData>(StringComparer.Ordinal);
            var localMap=_queue.Batches(server,group:groupId,summaries:true).ToDictionary(b=>b.Id);
            foreach(var rb in list.EnumerateArray())
            {
                var bid=Text(rb,"id");
                if(bid.Length==0)continue;
                _deletedServerBatches.TryRemove(bid,out _);
                var rbStatus=Text(rb,"status");
                var rbReceived=IntCount(rb,"received_pages");
                var rbScope=OnlineWorkspace.ScopeKeyForRemote(rb);
                var inTargetScope=isPoolTarget||(!string.IsNullOrEmpty(targetScopeKey)&&rbScope==targetScopeKey);
                RemoteBatchData? cached=null;
                prior?.Batches.TryGetValue(bid,out cached);
                localMap.TryGetValue(bid,out var localBatch);
                var hasReceipt=rb.TryGetProperty("admitted_page_ids",out var ids) && ids.ValueKind==JsonValueKind.Array;
                var admitted=hasReceipt ? ids.EnumerateArray().Select(v=>v.GetString()!).ToHashSet(StringComparer.Ordinal) : [];
                var excluded=rb.TryGetProperty("excluded_page_ids",out var ex) && ex.ValueKind==JsonValueKind.Array
                    ? ex.EnumerateArray().Select(v=>v.GetString()!).ToHashSet(StringComparer.Ordinal) : [];
                var localPages=localBatch is null ? null : _queue.Pages(bid).ToDictionary(p=>p.CaptureId);
                // Settled local units carry the full recognition result and need no per-unit HTTP request.
                var settledLocal=rbStatus=="paired" && hasReceipt && localPages is not null
                    && admitted.Count==rbReceived && admitted.All(id=>localPages.TryGetValue(id,out var page) && page.Status=="uploaded" && page.RecognitionJson!="{}")
                    && excluded.All(localPages.ContainsKey)
                    && localPages.Values.All(p=>p.Status=="excluded" || admitted.Contains(p.CaptureId));
                if(localPages is not null && hasReceipt && (localBatch!.Status!="paired" || localPages.Values.Any(p=>!p.Admitted && p.Status!="excluded")))
                    _queue.ApplyAdmissionReceipt(bid,admitted,excluded,rbStatus=="paired");
                if (localPages is not null && rbStatus=="paired") ReleaseRosImages(bid,rb);
                IReadOnlyList<JsonElement> pages;
                if(!inTargetScope || settledLocal || rbReceived==0 && excluded.Count==0 && hasReceipt)
                {
                    pages=cached is not null && Text(cached.Batch,"status")==rbStatus && cached.Pages.Count==rbReceived+excluded.Count
                        ? cached.Pages : Array.Empty<JsonElement>();
                }
                else if(!force&&cached is not null&&Text(cached.Batch,"status")=="paired"&&rbStatus=="paired"&&cached.Pages.Count==rbReceived+excluded.Count&&cached.Pages.Count>0)
                {
                    pages=cached.Pages;
                }
                else
                {
                    try
                    {
                        timeout.CancelAfter(TimeSpan.FromSeconds(10));
                        var pageArray=await api.Get($"scan-batches/{bid}/pages",timeout.Token);
                        if(_disposed || epoch!=Interlocked.Read(ref _projectEpoch) || !ReferenceEquals(api,_api))return;
                        timeout.CancelAfter(Timeout.InfiniteTimeSpan);
                        pages=pageArray.EnumerateArray().Select(p=>p.Clone()).ToArray();
                    }
                    catch(ApiException err)when(err.StatusCode==404)
                    {
                        _deletedServerBatches[bid]=1;
                        continue;
                    }
                }
                batches[bid]=new RemoteBatchData(rb.Clone(),pages);
                if(pages.Count>0 && localPages is not null && !settledLocal)
                {
                    foreach(var p in pages)
                        if(localPages.TryGetValue(Text(p,"id"),out var lp))ApplyRemote(lp,p);
                    if(!hasReceipt)RecordPageAdmissions(bid,pages,rbStatus=="paired");
                }
            }
            foreach(var localBatch in localMap.Values)
            {
                if(batches.ContainsKey(localBatch.Id))continue;
                var hadRemote=_queue.Pages(localBatch.Id).Any(p=>p.Status=="uploaded")||localBatch.Status=="paired";
                if(hadRemote)_deletedServerBatches[localBatch.Id]=1;
            }
            if(_disposed||epoch!=Interlocked.Read(ref _projectEpoch)||server!=_server)return;
            _remoteGroups[groupId]=new RemoteGroupSnapshot(groupId,Environment.TickCount64,batches);
            _lastOnlineProbeAt=Environment.TickCount64;
        }
        catch(ApiException error)when(error.StatusCode==403)
        {
            _revoked=true;_online=false;_captureCancel?.Cancel();
            if(force)throw new InvalidOperationException("设备授权已停用，请先核查设备授权。");
        }
        catch(Exception error)when(error is not OutOfMemoryException)
        {
            _online=false;
            lock(_batchJobLock){_batchJobCts?.Cancel();}
            if(force)throw new InvalidOperationException("与服务器连接已断开，已停止上传和新的扫描。",error);
        }
    }

    private static int IntCount(JsonElement obj,string key)=>obj.ValueKind==JsonValueKind.Object&&obj.TryGetProperty(key,out var val)&&val.ValueKind==JsonValueKind.Number&&val.TryGetInt32(out var n)?n:0;

    private bool HasRegisteredDeviceForCurrentServer()
    {
        if (_selfTest) return true;
        if (_server.Length == 0) return false;
        try
        {
            using var identity = new DeviceIdentity(_server, Path.Combine(_queue.Root, "devices"), create: false, selfTest: _selfTest);
            return !string.IsNullOrWhiteSpace(identity.DeviceId);
        }
        catch (Exception) { return false; }
    }

    private async Task EnsureGroupWritableOnlineAsync(string groupId,BatchRow? existingBatch=null,bool opensFreshUnit=false)
    {
        if(_revoked)throw new InvalidOperationException("设备授权已失效，请重新连接并核查授权。");
        if(string.IsNullOrEmpty(_project))throw new InvalidOperationException("请先选择并打开考试项目。");

        if(!_online || _recoveryOnly || _api is not {LoggedIn:true})
        {
            if(_selfTest)return;
            throw new InvalidOperationException("当前已离线，已停止上传和新的扫描；恢复在线连接后可继续操作。");
        }
        var packageData=await FetchProjectPackageAsync(_project)??throw new InvalidOperationException("项目已切换，请重新操作。");
        var group=packageData.TryGetProperty("groups",out var groupsEl)?groupsEl.EnumerateArray().FirstOrDefault(g=>Text(g,"id")==groupId):default;
        if(group.ValueKind==JsonValueKind.Undefined)throw new InvalidOperationException("当前题卡组在服务器上不存在或未发布，请返回重选。");
        if(group.TryGetProperty("frozen",out var frozenEl)&&frozenEl.GetBoolean())throw new InvalidOperationException("该题卡成绩已发布锁定，不能继续新建批次、扫描或导入。");
        var tpl=group.TryGetProperty("template",out var tProp)?tProp:default;
        if(tpl.ValueKind!=JsonValueKind.Object||Text(tpl,"id").Length==0)throw new InvalidOperationException("当前题卡配置无效，请刷新项目配置。");
        if(existingBatch is not null)
        {
            var latestTplId=Text(tpl,"id");
            var latestTplRev=tpl.GetProperty("revision").GetInt32();
            var latestHash=Text(group,"config_sha256");
            if(existingBatch.TemplateId!=latestTplId||existingBatch.TemplateRevision!=latestTplRev||(existingBatch.ConfigSha256.Length>0&&latestHash.Length>0&&existingBatch.ConfigSha256!=latestHash))
                throw new InvalidOperationException("题卡版式或配置已更新，当前批次不可继续采集，请使用最新题卡新建批次。");
            RefreshBatchStatisticsMode(existingBatch,group);
            var hasSyncedPages=existingBatch.Status=="paired"||_queue.Pages(existingBatch.Id).Any(p=>p.Status=="uploaded")||(_remoteGroups.TryGetValue(groupId,out var snap)&&snap.Batches.ContainsKey(existingBatch.Id));
            if(hasSyncedPages)
            {
                try
                {
                    var remoteBatch=await _api.Get($"scan-batches/{existingBatch.Id}",_lifetime.Token);
                    if(remoteBatch.TryGetProperty("group_frozen",out var gf)&&gf.GetBoolean())throw new InvalidOperationException("该题卡成绩已发布，请先在后台发起复核。");
                    var rStatus=Text(remoteBatch,"status");
                    if(rStatus=="frozen"||rStatus=="paired"&&!opensFreshUnit)throw new InvalidOperationException(rStatus=="paired"?"该批次已在服务器确认配页，请新建批次。":"该批次在服务器已被冻结，请先核查处理。");
                }
                catch(ApiException err)when(err.StatusCode==404)
                {
                    _deletedServerBatches[existingBatch.Id]=1;
                    Freeze(existingBatch,"该批次在服务器上已不存在，本地原图保留。");
                    throw new InvalidOperationException("该批次在服务器上已不存在，已停止继续采集。");
                }
                catch(ApiException err)when(err.StatusCode==403)
                {
                    _revoked=true;_online=false;_captureCancel?.Cancel();
                    throw new InvalidOperationException("设备授权已失效。");
                }
            }
        }
    }

    private async Task ReconcileOnReconnectAsync()
    {
        try
        {
            if(_disposed||_lifetime.IsCancellationRequested||_recoveryOnly||string.IsNullOrEmpty(_project))return;
            await FetchProjectPackageAsync(_project);
            foreach(var gid in _remoteGroups.Keys.ToArray())
            {
                if(_disposed||_lifetime.IsCancellationRequested)return;
                await SyncGroupAsync(gid,force:true);
            }
            Changed?.Invoke();
        }
        catch(Exception)when(!_disposed){}
    }

    private BatchJobSnapshot? SnapshotBatchJob(){lock(_batchJobLock)return _batchJob;}

    private object StartBatchOperation(JsonElement args)
    {
        var operation=Text(args,"operation");
        if(operation is not ("retry" or "sendForReview" or "exclude"))throw new ArgumentException("不支持的批量操作类型。");
        var groupId=Text(args,"group_id");
        var jobKey=Text(args,"job_key");
        if(!args.TryGetProperty("papers",out var papersEl)||papersEl.ValueKind!=JsonValueKind.Array||papersEl.GetArrayLength()==0)
            throw new ArgumentException("请先选择要处理的纸张。");
        var requestedPapers=new List<(string PaperKey,string BatchId,int SheetNumber,string[] CaptureIds,string ExpectedTplId,int ExpectedTplRev,string ExpectedHash)>();
        foreach(var item in papersEl.EnumerateArray())
        {
            var pKey=Text(item,"paper_key");
            var bId=Text(item,"batch_id");
            var sNum=item.TryGetProperty("sheet_number",out var sn)&&sn.ValueKind==JsonValueKind.Number?sn.GetInt32():0;
            var cIds=item.TryGetProperty("capture_ids",out var cidArr)&&cidArr.ValueKind==JsonValueKind.Array
                ?cidArr.EnumerateArray().Select(c=>c.GetString()??"").Where(c=>c.Length>0).Distinct().ToArray()
                :Array.Empty<string>();
            var expTpl=Text(item,"expected_template_id");
            var expRev=item.TryGetProperty("expected_template_revision",out var er)&&er.ValueKind==JsonValueKind.Number?er.GetInt32():0;
            var expHash=Text(item,"expected_config_sha256");
            if(bId.Length>0&&cIds.Length>0)requestedPapers.Add((pKey.Length>0?pKey:$"{bId}:{cIds[0]}",bId,sNum,cIds,expTpl,expRev,expHash));
        }
        if(requestedPapers.Count==0)throw new ArgumentException("所选纸张缺少有效捕获标识。");

        BatchJobSnapshot snapshot;
        lock(_batchJobLock)
        {
            if(_batchJob is {Running:true} active)
            {
                if(jobKey.Length>0&&active.JobKey==jobKey)return new{started=false,duplicate=true,job=active};
                throw new InvalidOperationException("已有批量处理任务正在进行，请等待当前任务完成。");
            }
            if(jobKey.Length>0&&_batchJob is {Completed:true} finished&&finished.JobKey==jobKey)
                return new{started=false,duplicate=true,job=finished};

            _batchJobCts?.Dispose();
            _batchJobCts=CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
            var token=_batchJobCts.Token;
            var epoch=Interlocked.Read(ref _projectEpoch);
            var server=_server;
            snapshot=new BatchJobSnapshot(Guid.NewGuid().ToString(),jobKey,operation,groupId,true,false,requestedPapers.Count,0,0,0,0,Array.Empty<BatchJobItem>());
            _batchJob=snapshot;
            _batchJobTask=Task.Run(()=>RunBatchOperationAsync(snapshot.JobId,operation,groupId,requestedPapers,epoch,server,token));
        }
        Changed?.Invoke();
        return new{started=true,duplicate=false,job=snapshot};
    }

    private async Task RunBatchOperationAsync(
        string jobId,
        string operation,
        string groupId,
        List<(string PaperKey,string BatchId,int SheetNumber,string[] CaptureIds,string ExpectedTplId,int ExpectedTplRev,string ExpectedHash)> papers,
        long epoch,
        string server,
        CancellationToken cancel)
    {
        var items=new List<BatchJobItem>(papers.Count);
        int succeeded=0,skipped=0,failed=0;
        var remoteSnap=_remoteGroups.TryGetValue(groupId,out var rg)?rg:null;
        JsonElement? activeGroup=null;
        if(_packages.TryGetValue(_project,out var pkg)&&pkg.TryGetProperty("groups",out var gArr))
            activeGroup=gArr.EnumerateArray().FirstOrDefault(g=>Text(g,"id")==groupId);
        var groupFrozen=activeGroup is JsonElement ag&&ag.ValueKind==JsonValueKind.Object&&ag.TryGetProperty("frozen",out var fr)&&fr.ValueKind==JsonValueKind.True;
        var activeTpl=activeGroup is JsonElement ag2&&ag2.ValueKind==JsonValueKind.Object&&ag2.TryGetProperty("template",out var tEl)?tEl:default;
        var activeTplId=activeTpl.ValueKind==JsonValueKind.Object?Text(activeTpl,"id"):"";
        var activeTplRev=activeTpl.ValueKind==JsonValueKind.Object&&activeTpl.TryGetProperty("revision",out var rEl)?rEl.GetInt32():0;
        var activeHash=activeGroup is JsonElement ag3&&ag3.ValueKind==JsonValueKind.Object?Text(ag3,"config_sha256"):"";

        foreach(var target in papers)
        {
            if(_disposed||cancel.IsCancellationRequested||epoch!=Interlocked.Read(ref _projectEpoch)||server!=_server)break;
            string itemStatus,itemReason;
            try
            {
                if(Capturing||Stopping||_uploadGate.CurrentCount==0)
                {
                    itemStatus="skipped";itemReason=Capturing||Stopping?"正在采集或停止中，已跳过本张":"正在上传同步，已跳过本张";
                }
                else if(operation=="exclude")
                {
                    if(groupFrozen)
                    {
                        itemStatus="skipped";itemReason="当前题卡成绩已发布锁定";
                    }
                    else
                    {
                        var primaryPageId = target.CaptureIds.FirstOrDefault() ?? "";
                        await DeleteSheetAsync(groupId, target.BatchId, primaryPageId, "", cancel);
                        itemStatus="succeeded";itemReason="已删除该扫描记录，可直接重扫";
                    }
                }
                else
                {
                    var batch=_queue.FindBatch(target.BatchId,server,groupId.Length==0?null:groupId);
                    if(batch is null)
                    {
                        itemStatus="skipped";itemReason="本机队列中无此纸张原图记录";
                    }
                    else if(target.ExpectedTplId.Length>0&&(batch.TemplateId!=target.ExpectedTplId||(target.ExpectedTplRev>0&&batch.TemplateRevision!=target.ExpectedTplRev)||(target.ExpectedHash.Length>0&&batch.ConfigSha256.Length>0&&batch.ConfigSha256!=target.ExpectedHash)))
                    {
                        itemStatus="skipped";itemReason="所属批次题卡版本与操作前不一致";
                    }
                    else if(groupFrozen)
                    {
                        itemStatus="skipped";itemReason="当前题卡成绩已发布锁定";
                    }
                    else if(batch.Status=="paired"||(remoteSnap is not null&&remoteSnap.Batches.TryGetValue(batch.Id,out var rb)&&Text(rb.Batch,"status")=="paired"))
                    {
                        itemStatus="skipped";itemReason="该批次已在服务器确认配页";
                    }
                    else if(operation!="exclude"&&activeTplId.Length>0&&(batch.TemplateId!=activeTplId||batch.TemplateRevision!=activeTplRev||(activeHash.Length>0&&batch.ConfigSha256.Length>0&&batch.ConfigSha256!=activeHash)))
                    {
                        itemStatus="skipped";itemReason="所属批次题卡版式已过期，不可提交";
                    }
                    else
                    {
                        var allBatchPages=_queue.Pages(batch.Id);
                        var selectedPages=allBatchPages.Where(p=>target.CaptureIds.Contains(p.CaptureId)).ToArray();
                        if(selectedPages.Length==0)
                        {
                            itemStatus="skipped";itemReason="未找到对应的本机捕获页";
                        }
                        else if(selectedPages.Any(p=>p.Admitted))
                        {
                            itemStatus="skipped";itemReason="已入库的题卡可在后台查看结果";
                        }
                        else if(operation=="exclude")
                        {
                            if(selectedPages.All(p=>p.Status=="excluded"))
                            {
                                itemStatus="skipped";itemReason="该纸张已处于排除状态";
                            }
                            else
                            {
                                var relatedIds=allBatchPages.Where(p=>batch.CaptureMode=="duplex"
                                    ?selectedPages.Any(s=>s.Sequence==p.Sequence)
                                    :selectedPages.Any(s=>s.CaptureId==p.CaptureId))
                                    .Where(p=>p.Status!="excluded")
                                    .Select(p=>p.CaptureId).Distinct().ToArray();
                                if(relatedIds.Length==0)
                                {
                                    itemStatus="skipped";itemReason="该纸张无可排除页面";
                                }
                                else if(selectedPages.Any(p=>p.CloudReceived) || remoteSnap is not null&&remoteSnap.Batches.TryGetValue(batch.Id,out _))
                                {
                                    if(!_online||_api?.LoggedIn!=true||_revoked)throw new InvalidOperationException("需要在线连接以同步服务端排除记录。");
                                    await _api.Post($"scanner/batches/{batch.Id}/exclude",new{page_ids=relatedIds,reason="操作员在扫描台批量排除并保留原图"},cancel);
                                    _queue.ExcludePages(relatedIds);
                                    _queue.BatchStatus(batch.Id,"open");
                                    itemStatus="succeeded";itemReason=$"已一次排除 {relatedIds.Length} 面并保留原图";
                                }
                                else
                                {
                                    _queue.ExcludePages(relatedIds);
                                    _queue.BatchStatus(batch.Id,"open");
                                    itemStatus="succeeded";itemReason=$"已本地排除 {relatedIds.Length} 面并保留原图";
                                }
                            }
                        }
                        else if(operation=="sendForReview")
                        {
                            if(!_online||_api?.LoggedIn!=true||_revoked)throw new InvalidOperationException("送人工核查需要在线连接服务器。");
                            if(selectedPages.All(p=>p.Status=="excluded"))
                            {
                                itemStatus="skipped";itemReason="已排除页不送人工核查";
                            }
                            else if(selectedPages.All(p=>p.Status=="uploaded"))
                            {
                                itemStatus="skipped";itemReason="该纸张页面已上传服务器";
                            }
                            else
                            {
                                try
                                {
                                    var reviewCandidates=ResolveCompleteSheetPagesForReview(batch,allBatchPages,selectedPages,remoteSnap);
                                    await SendPagesForReviewAsync(batch,reviewCandidates,cancel);
                                    itemStatus="succeeded";itemReason=$"已上传完整题卡 {reviewCandidates.Length} 面原图至云端待审查";
                                }
                                catch(InvalidOperationException guardErr)
                                {
                                    itemStatus="skipped";itemReason=guardErr.Message;
                                }
                            }
                        }
                        else // retry
                        {
                            if(batch.Error.StartsWith("原图已送交")||batch.Error.StartsWith("同步被服务器拒绝"))
                            {
                                itemStatus="skipped";itemReason="服务端核查或拒收批次请先刷新状态或核对考号";
                            }
                            else if(selectedPages.Any(p=>p.CloudReceived || p.Status is "uploaded" or "excluded"))
                            {
                                itemStatus="skipped";itemReason="已上传或已排除页面不可重新识别";
                            }
                            else if(selectedPages.Any(p=>HasManualReview(p.RecognitionJson)))
                            {
                                itemStatus="skipped";itemReason="已人工更正考号的答卷保留人工结果";
                            }
                            else
                            {
                                var retried=0;
                                foreach(var rp in selectedPages)
                                {
                                    var quality=JsonSerializer.Deserialize<QualityReport>(rp.QualityJson,new JsonSerializerOptions{PropertyNameCaseInsensitive=true});
                                    if(quality?.Issues is ["missing_markers"]&&rp.Status=="blocked")
                                    {
                                        quality=await Task.Run(()=>{using var img=Image.FromFile(rp.Path);return QualityInspector.Inspect(img,batch,rp.Side,quality.Options);},cancel);
                                        _queue.UpdateQualityReport(rp.CaptureId,quality);
                                        if(!quality.Passed){_queue.PageError(rp.CaptureId,quality.Summary,true);Freeze(batch,quality.Summary);throw new InvalidOperationException(quality.Summary);}
                                    }
                                    if(quality?.Passed!=true)throw new InvalidOperationException("未通过质量检查，请排除重扫或送核查");
                                    await Recognize(batch,rp);
                                    retried++;
                                }
                                if(!_queue.Pages(batch.Id).Any(p=>p.Status=="blocked"))
                                {
                                    TryPairLocallyWithAnomalySupport(batch);
                                }
                                itemStatus="succeeded";itemReason=$"已重新识别 {retried} 面";
                            }
                        }
                    }
                }
            }
            catch(ApiException err)when(err.StatusCode==403)
            {
                _revoked=true;_online=false;_captureCancel?.Cancel();
                itemStatus="failed";itemReason="设备授权已失效";
            }
            catch(Exception err)when(err is not OutOfMemoryException)
            {
                itemStatus="failed";itemReason=err.Message;
            }

            if(itemStatus=="succeeded")succeeded++;
            else if(itemStatus=="skipped")skipped++;
            else failed++;
            items.Add(new BatchJobItem(target.PaperKey,target.BatchId,target.SheetNumber,itemStatus,itemReason));

            lock(_batchJobLock)
            {
                if(_disposed||_batchJob is null||_batchJob.JobId!=jobId)return;
                _batchJob=_batchJob with{Done=items.Count,SucceededCount=succeeded,SkippedCount=skipped,FailedCount=failed,Items=items.ToArray()};
            }
            if(!cancel.IsCancellationRequested)Changed?.Invoke();
        }

        if(groupId.Length>0&&_online&&!cancel.IsCancellationRequested)
        {
            var scopeHint=papers.FirstOrDefault().BatchId is {Length:>0} bid&&_queue.FindBatch(bid,server) is { } lb
                ?OnlineWorkspace.ScopeKeyForLocal(lb)
                :null;
            try{await SyncGroupAsync(groupId,force:true,targetScopeKey:scopeHint);}catch{}
        }

        lock(_batchJobLock)
        {
            if(_disposed||_batchJob is null||_batchJob.JobId!=jobId)return;
            _batchJob=_batchJob with{Running=false,Completed=true,Done=items.Count,SucceededCount=succeeded,SkippedCount=skipped,FailedCount=failed,Items=items.ToArray()};
        }
        if(!_disposed&&!cancel.IsCancellationRequested)Changed?.Invoke();
    }

    private static bool AutomaticUpload(JsonElement args) => args.TryGetProperty("automatic",out var value) && value.ValueKind==JsonValueKind.True;

    private async Task<object> StartNormalUploadAsync(JsonElement args)
    {
        var automatic = AutomaticUpload(args);
        if((Capturing && !automatic)||_connecting||_tickRunning||_uploadGate.CurrentCount==0)
            throw new InvalidOperationException("请等待当前采集或上传操作完成。");

        var uploadBatchId=Text(args,"batch_id");
        var uploadGroupId=Text(args,"group_id");
        var uploadScopeKey=Text(args,"scope_key");
        var jobKey=Text(args,"job_key");

        if(uploadGroupId.Length==0&&uploadBatchId.Length>0)
        {
            var anchor=_queue.FindBatch(uploadBatchId,_server,project:_project);
            if(anchor is not null){uploadGroupId=anchor.GroupId;if(uploadScopeKey.Length==0)uploadScopeKey=OnlineWorkspace.ScopeKeyForLocal(anchor);}
        }
        if(uploadGroupId.Length==0||uploadScopeKey.Length==0)
            throw new InvalidOperationException("请先进入要上传的扫描批次。");

        HashSet<string>? retryBatchIds=null;
        if(args.TryGetProperty("retry_batch_ids",out var rbi)&&rbi.ValueKind==JsonValueKind.Array)
        {
            var ids=rbi.EnumerateArray().Select(x=>x.GetString()??"").Where(s=>s.Length>0).ToHashSet(StringComparer.Ordinal);
            if(ids.Count>0)retryBatchIds=ids;
        }

        var requestedIds=retryBatchIds;
        if(args.TryGetProperty("batch_ids",out var requested) && requested.ValueKind==JsonValueKind.Array)
            requestedIds=requested.EnumerateArray().Select(v=>v.GetString()??"").ToHashSet(StringComparer.Ordinal);
        var confirmOnly=args.TryGetProperty("confirm_only",out var intent) && intent.ValueKind==JsonValueKind.True;
        if(!_selfTest)await EnsureGroupWritableOnlineAsync(uploadGroupId);
        if(_online&&!_recoveryOnly&&!_revoked)
            await SyncGroupAsync(uploadGroupId,force:false,targetScopeKey:uploadScopeKey);
        if(!_online||_revoked||_api is not {LoggedIn:true})
            throw new InvalidOperationException("请重新连接服务器并刷新批次后，再上传正常卷。");

        var isPoolUpload = OnlineWorkspace.IsPoolScope(uploadScopeKey, uploadGroupId);
        var projectBatches=_queue.Batches(_server,_project).ToArray();
        if (!Capturing && !Processing)
        {
            foreach(var ob in projectBatches.Where(b=>b.GroupId==uploadGroupId&&(isPoolUpload||OnlineWorkspace.ScopeKeyForLocal(b)==uploadScopeKey)&&b.Status=="open"))
                TryPairRecognized(ob);
        }
        else if (automatic)
        {
            foreach(var ob in projectBatches.Where(b=>b.GroupId==uploadGroupId&&(isPoolUpload||OnlineWorkspace.ScopeKeyForLocal(b)==uploadScopeKey)&&b.Status=="open"&&b.LocalGroupId.Length>0&&IndependentCaptureUnits(b)))
                TryPairRecognized(ob);
        }
        projectBatches=_queue.Batches(_server,_project).ToArray();

        var activePkgNullable=_packages.TryGetValue(_project,out var pkgVal)?pkgVal:(JsonElement?)null;
        JsonElement? activeGroupPkg=null;
        if(activePkgNullable is JsonElement ap&&ap.TryGetProperty("groups",out var gpArr))
        {
            var found=gpArr.EnumerateArray().FirstOrDefault(g=>Text(g,"id")==uploadGroupId);
            if(found.ValueKind==JsonValueKind.Object)activeGroupPkg=found;
        }
        var remoteSnap=_remoteGroups.TryGetValue(uploadGroupId,out var rg)?rg:null;
        var deletedIds=new HashSet<string>(_deletedServerBatches.Keys);

        var plan=OnlineWorkspace.EvaluateNormalUploadScope(
            uploadGroupId,uploadScopeKey,projectBatches,_queue.Pages,remoteSnap,
            activeGroupPkg,activePkgNullable,_remoteGroups,deletedIds,automatic ? null : retryBatchIds);

        IReadOnlyList<NormalUploadUnit> selectedUnits=plan.Units.Where(u=>
            (requestedIds is null || requestedIds.Contains(u.BatchId)) && (!confirmOnly || u.PendingFaceCount==0)).ToArray();

        if (automatic && (Capturing || Processing))
        {
            // Split single-sided and automatic-duplex sheets get a fresh batch before the next sheet.
            var sealedIds = projectBatches.Where(b => b.Status=="local_paired" && b.LocalGroupId.Length>0 && IndependentCaptureUnits(b))
                .Select(b=>b.Id).ToHashSet(StringComparer.Ordinal);
            selectedUnits=selectedUnits.Where(u=>sealedIds.Contains(u.BatchId)).Take(12).ToArray();
        }

        if(selectedUnits.Count==0)
        {
            var targets=projectBatches.Where(b=>b.GroupId==uploadGroupId && OnlineWorkspace.ScopeKeyForLocal(b)==uploadScopeKey
                && (requestedIds is null || requestedIds.Contains(b.Id))).ToArray();
            if(targets.Length>0 && targets.All(b=>b.Status=="paired"))
            {
                Notify("所选题卡已入库。");
                return new{started=false,already_admitted=true};
            }
            if(plan.Skipped.Count>0)
                throw new InvalidOperationException($"当前批次暂无可上传的正常卷，其余 {plan.RemainingPendingSheets} 张仍需核对：{plan.Skipped[0].Reason}");
            throw new InvalidOperationException("当前批次暂无待上传的正常答卷。");
        }

        BatchJobSnapshot snapshot;
        lock(_batchJobLock)
        {
            if(_batchJob is {Running:true} active)
            {
                if(jobKey.Length>0&&active.JobKey==jobKey)return new{started=false,duplicate=true,job=active};
                throw new InvalidOperationException("已有批量处理任务正在进行，请等待当前任务完成。");
            }
            if(jobKey.Length>0&&_batchJob is {Completed:true} finished&&finished.JobKey==jobKey)
                return new{started=false,duplicate=true,job=finished};

            _batchJobCts?.Dispose();
            _batchJobCts=CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
            var token=_batchJobCts.Token;
            var epoch=Interlocked.Read(ref _projectEpoch);
            var server=_server;
            snapshot=new BatchJobSnapshot(
                Guid.NewGuid().ToString(),
                jobKey,
                "uploadNormal",
                uploadGroupId,
                true,
                false,
                selectedUnits.Count,
                0,
                0,
                0,
                0,
                Array.Empty<BatchJobItem>(),
                "",
                uploadScopeKey,
                plan.RemainingPendingSheets);
            _batchJob=snapshot;
            _batchJobTask=Task.Run(()=>RunNormalUploadAsync(snapshot.JobId,uploadGroupId,uploadScopeKey,selectedUnits,plan.RemainingPendingSheets,epoch,server,automatic,confirmOnly,token));
        }
        Changed?.Invoke();
        return new{started=true,duplicate=false,job=snapshot,uploadable_sheets=selectedUnits.Sum(u=>u.SheetCount),remaining_pending_sheets=plan.RemainingPendingSheets};
    }

    private async Task RunNormalUploadAsync(
        string jobId,
        string groupId,
        string scopeKey,
        IReadOnlyList<NormalUploadUnit> units,
        int initialRemainingPending,
        long epoch,
        string server,
        bool automatic,
        bool confirmOnly,
        CancellationToken cancel)
    {
        var items=new List<BatchJobItem>(units.Count);
        int succeeded=0,skipped=0,failed=0;
        var pausedReason="";
        var diagnosticScope=_diagnostics.ScopeFor(server);
        var uploadedPages=0;
        string? diagnosticFailure=null;

        if(!await _uploadGate.WaitAsync(0,cancel))
        {
            lock(_batchJobLock)
            {
                if(_disposed||_batchJob is null||_batchJob.JobId!=jobId)return;
                _batchJob=_batchJob with{Running=false,Completed=true,PausedReason="当前已有上传通道占用，请稍后重试。"};
            }
            Changed?.Invoke();
            return;
        }

        var jobSync = new object();
        var startedUnits = new HashSet<string>(StringComparer.Ordinal);
        using var pauseCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        var uploadThreads = ScanSettings.ResolveUploadThreads();
        using var uploadLimiter = new SemaphoreSlim(uploadThreads, uploadThreads);

        _diagnostics.Record(diagnosticScope,"upload_started",pages:units.Sum(unit=>unit.PendingFaceCount));
        try
        {
            Notify(confirmOnly ? "正在确认题卡入库。" : $"正在并发提交正常题卡（{uploadThreads} 线程）。");
            try
            {
                await Parallel.ForEachAsync(
                    units,
                    new ParallelOptions { MaxDegreeOfParallelism = uploadThreads, CancellationToken = pauseCts.Token },
                    async (unit, ct) =>
                    {
                        lock (jobSync)
                        {
                            if (_disposed || ct.IsCancellationRequested || epoch != Interlocked.Read(ref _projectEpoch) || server != _server)
                            {
                                diagnosticFailure ??= "cancelled";
                                if (pausedReason.Length == 0) pausedReason = "操作已取消或已切换项目";
                                pauseCts.Cancel();
                                return;
                            }
                            if (_revoked)
                            {
                                diagnosticFailure ??= "server_rejected";
                                if (pausedReason.Length == 0) pausedReason = "设备授权已失效，任务已暂停";
                                pauseCts.Cancel();
                                return;
                            }
                            if (!_online || _api is not { LoggedIn: true })
                            {
                                diagnosticFailure ??= "offline";
                                if (pausedReason.Length == 0) pausedReason = "网络连接已断开，待重连后重试";
                                pauseCts.Cancel();
                                return;
                            }
                            startedUnits.Add(unit.BatchId);
                        }

                        string itemStatus, itemReason;
                        var pauseWholeJob = false;
                        var unitBatch = _queue.FindBatch(unit.BatchId,server,groupId);
                        try
                        {
                            if (unitBatch is null)
                            {
                                itemStatus = "skipped"; itemReason = "本机队列中已无该子批次记录";
                            }
                            else if (automatic && (unitBatch.Status == "frozen" || (Capturing || Processing) && unitBatch.Status != "local_paired" && unitBatch.Status != "paired"))
                            {
                                itemStatus = "skipped"; itemReason = "题卡仍需识读或人工核对";
                            }
                            else if (unitBatch.Status == "paired")
                            {
                                itemStatus = "skipped"; itemReason = "该单元已在服务器确认入库";
                            }
                            else
                            {
                                if (unitBatch.Status is "open" or "frozen")
                                {
                                    TryPairLocallyWithAnomalySupport(unitBatch, throwOnIncomplete: true);
                                    unitBatch = _queue.FindBatch(unit.BatchId,server,groupId) ?? throw new InvalidOperationException("扫描批次已变更，请刷新后重试。");
                                }
                                var pages = _queue.Pages(unitBatch.Id);
                                if (pages.All(p => p.Status == "excluded"))
                                {
                                    itemStatus = "skipped"; itemReason = "该单元页面已全部排除";
                                }
                                else if (await UploadReadyBatchAsync(_api!, unitBatch, pages, true, ct, () => Interlocked.Increment(ref uploadedPages), confirmOnly, uploadLimiter))
                                {
                                    itemStatus = "succeeded"; itemReason = $"服务端已确认（{unit.ModeLabel} · {unit.SheetCount} 张）";
                                }
                                else
                                {
                                    itemStatus = "failed"; itemReason = "服务端尚未确认配页，请刷新后重试";
                                }
                            }
                        }
                        catch (ApiException error) when (error.StatusCode == 403)
                        {
                            diagnosticFailure ??= "server_rejected";
                            _revoked = true; _online = false; _captureCancel?.Cancel();
                            itemStatus = "failed"; itemReason = "设备授权已失效，任务已暂停";
                            pauseWholeJob = true;
                        }
                        catch (ApiException error) when (error.StatusCode is 404 or 409 or 422)
                        {
                            diagnosticFailure ??= "server_rejected";
                            if (error.StatusCode == 404) _deletedServerBatches[unit.BatchId] = 1;
                            if (unitBatch is not null) Freeze(unitBatch, "同步被服务器拒绝：" + error.Message);
                            itemStatus = "failed"; itemReason = "同步被服务器拒绝：" + error.Message;
                        }
                        catch (ApiException error) when (error.StatusCode == 425)
                        {
                            diagnosticFailure ??= "server_rejected";
                            itemStatus = "failed"; itemReason = "服务端正在识别该卷，请稍后重试：" + error.Message;
                        }
                        catch (DirectStorageException error)
                        {
                            diagnosticFailure ??= "storage_error";
                            itemStatus = "failed"; itemReason = "对象存储写入失败（未冻结，可重试，未影响其他页面）：" + error.Message;
                        }
                        catch (TransientUploadException error)
                        {
                            diagnosticFailure ??= "transient_error";
                            itemStatus = "failed"; itemReason = error.Message;
                        }
                        catch (ApiException error) when (error.StatusCode == 429 || error.StatusCode >= 500)
                        {
                            diagnosticFailure ??= "transient_error";
                            itemStatus = "failed"; itemReason = $"服务端暂时繁忙（HTTP {error.StatusCode}，已保留原图待重试）：{error.Message}";
                        }
                        catch (HttpRequestException error)
                        {
                            diagnosticFailure ??= "offline";
                            _online = false;
                            itemStatus = "failed"; itemReason = "网络连接中断，任务已暂停：" + error.Message;
                            pauseWholeJob = true;
                        }
                        catch (OperationCanceledException error) when (!cancel.IsCancellationRequested && !pauseCts.IsCancellationRequested)
                        {
                            diagnosticFailure ??= "timeout";
                            _online = false;
                            itemStatus = "failed"; itemReason = "网络请求超时，任务已暂停：" + error.Message;
                            pauseWholeJob = true;
                        }
                        catch (OperationCanceledException)
                        {
                            itemStatus = "failed"; itemReason = pausedReason.Length > 0 ? pausedReason : "操作已取消";
                        }
                        catch (Exception error) when (error is not OutOfMemoryException)
                        {
                            diagnosticFailure ??= cancel.IsCancellationRequested ? "cancelled" : "upload_error";
                            if (unitBatch is not null) Freeze(unitBatch, error.Message);
                            itemStatus = "failed"; itemReason = error.Message;
                        }

                        lock (jobSync)
                        {
                            if (itemStatus == "succeeded") succeeded++;
                            else if (itemStatus == "skipped") skipped++;
                            else failed++;
                            items.Add(new BatchJobItem(unit.PaperKey, unit.BatchId, unit.SheetNumber, itemStatus, itemReason));
                            if (pauseWholeJob)
                            {
                                if (pausedReason.Length == 0) pausedReason = itemReason;
                                pauseCts.Cancel();
                            }
                            lock (_batchJobLock)
                            {
                                if (_disposed || _batchJob is null || _batchJob.JobId != jobId) return;
                                _batchJob = _batchJob with { Done = items.Count, SucceededCount = succeeded, SkippedCount = skipped, FailedCount = failed, Items = items.ToArray(), PausedReason = pausedReason };
                            }
                        }
                        if (!cancel.IsCancellationRequested) Changed?.Invoke();
                    });
            }
            catch (OperationCanceledException) when (!cancel.IsCancellationRequested)
            {
                // Stopped due to pauseWholeJob
            }
            catch (OperationCanceledException)
            {
                diagnosticFailure ??= "cancelled";
                if (pausedReason.Length == 0) pausedReason = "操作已取消或已切换项目";
            }

            lock (jobSync)
            {
                var recorded = new HashSet<string>(items.Select(i => i.BatchId), StringComparer.Ordinal);
                foreach (var unit in units)
                {
                    if (recorded.Contains(unit.BatchId)) continue;
                    failed++;
                    items.Add(new BatchJobItem(unit.PaperKey, unit.BatchId, unit.SheetNumber, "failed", pausedReason.Length > 0 ? pausedReason : "任务已取消"));
                }
                lock (_batchJobLock)
                {
                    if (!_disposed && _batchJob is not null && _batchJob.JobId == jobId)
                        _batchJob = _batchJob with { Done = items.Count, SucceededCount = succeeded, SkippedCount = skipped, FailedCount = failed, Items = items.ToArray(), PausedReason = pausedReason };
                }
            }
        }
        finally
        {
            _uploadGate.Release();
            if(failed>0||diagnosticFailure is not null||cancel.IsCancellationRequested)
                _diagnostics.Record(diagnosticScope,"upload_failed","warning",pages:uploadedPages,
                    reason:diagnosticFailure??(cancel.IsCancellationRequested?"cancelled":"upload_error"));
            else _diagnostics.Record(diagnosticScope,"upload_completed",pages:uploadedPages);
        }

        // First persist all sub-batch outcomes above, then refresh package/remote scope BEFORE marking Completed.
        if(!_disposed&&!cancel.IsCancellationRequested&&epoch==Interlocked.Read(ref _projectEpoch)&&server==_server&&_online&&!_revoked)
        {
            try
            {
                if(string.IsNullOrEmpty(pausedReason))await FetchProjectPackageAsync(_project);
                await SyncGroupAsync(groupId,force:true,targetScopeKey:scopeKey);
            }
            catch(Exception)when(!_disposed){}
        }

        var finalRemainingPending=initialRemainingPending;
        if(!_disposed&&epoch==Interlocked.Read(ref _projectEpoch)&&server==_server)
        {
            try
            {
                var updatedBatches=_queue.Batches(server,_project).ToArray();
                var activePkgNullable=_packages.TryGetValue(_project,out var pkgVal)?pkgVal:(JsonElement?)null;
                JsonElement? activeGroupPkg=null;
                if(activePkgNullable is JsonElement ap&&ap.TryGetProperty("groups",out var gpArr))
                {
                    var found=gpArr.EnumerateArray().FirstOrDefault(g=>Text(g,"id")==groupId);
                    if(found.ValueKind==JsonValueKind.Object)activeGroupPkg=found;
                }
                var remoteSnap=_remoteGroups.TryGetValue(groupId,out var rg)?rg:null;
                var deletedIds=new HashSet<string>(_deletedServerBatches.Keys);
                finalRemainingPending=OnlineWorkspace.EvaluateNormalUploadScope(
                    groupId,scopeKey,updatedBatches,_queue.Pages,remoteSnap,activeGroupPkg,activePkgNullable,_remoteGroups,deletedIds).RemainingPendingSheets;
            }
            catch(Exception)when(!_disposed){}
        }

        lock(_batchJobLock)
        {
            if(_disposed||_batchJob is null||_batchJob.JobId!=jobId)return;
            _batchJob=_batchJob with
            {
                Running=false,
                Completed=true,
                Done=items.Count,
                SucceededCount=succeeded,
                SkippedCount=skipped,
                FailedCount=failed,
                Items=items.ToArray(),
                PausedReason=pausedReason,
                RemainingPendingCount=finalRemainingPending,
            };
        }
        if(!_disposed&&!cancel.IsCancellationRequested)
        {
            Notify(pausedReason.Length>0
                ?pausedReason
                :failed>0
                    ?$"正常卷上传完成：成功 {succeeded} 个单元，失败 {failed} 个单元（其余 {finalRemainingPending} 张待核对）"
                    :$"正常卷已上传并确认 {succeeded} 个单元");
            Changed?.Invoke();
        }
    }

    private sealed record OverwritePlanItem(
        string BatchId,
        BatchRow Batch,
        string CandidateNumber,
        string StudentName,
        string ServerStatus,
        bool HasMarks,
        int MarkCount,
        string OtherGroupName,
        List<(BatchRow Batch, string[] PageIds)> LocalDuplicatesToExclude,
        bool CanOverwrite
    );

    private async Task<(bool Frozen, List<OverwritePlanItem> Items)> BuildDuplicateOverwritePlanAsync(string groupId, string[] requestedBatchIds, CancellationToken cancel)
    {
        if (string.IsNullOrWhiteSpace(groupId)) throw new InvalidOperationException("缺少题卡分组标识。");
        if (requestedBatchIds.Length == 0) throw new InvalidOperationException("请选择需要覆盖的重复答卷。");
        var allGroupBatches = _queue.Batches(_server, group: groupId).OrderBy(b => b.CreatedAt, StringComparer.Ordinal).ToArray();
        var byId = allGroupBatches.ToDictionary(b => b.Id, StringComparer.Ordinal);
        var selectedBatches = new List<(BatchRow Batch, string Candidate, string StudentName)>();
        var seenCandidates = new HashSet<string>(StringComparer.Ordinal);
        var rosterNames = new Dictionary<string, OnlineWorkspace.RosterEntry>(StringComparer.Ordinal);
        if (_packages.TryGetValue(_project, out var pkg) && pkg.TryGetProperty("groups", out var pkgGroups))
        {
            var g = pkgGroups.EnumerateArray().FirstOrDefault(x => Text(x, "id") == groupId);
            if (g.ValueKind == JsonValueKind.Object) rosterNames = OnlineWorkspace.ReadRoster(g);
        }

        foreach (var bid in requestedBatchIds.Distinct(StringComparer.Ordinal))
        {
            if (!byId.TryGetValue(bid, out var batch))
                throw new InvalidOperationException("所选批次在本机不存在，请刷新后重试。");
            var pages = _queue.Pages(batch.Id).Where(p => p.Status != "excluded").ToArray();
            var fronts = pages.Where(p => p.Side == "front").ToArray();
            if (fronts.Length != 1)
                throw new InvalidOperationException("覆盖操作仅支持逐张完整答卷，请先核对缺失或拆分页面。");
            var front = fronts[0];
            if (front.RecognitionJson == "{}")
                throw new InvalidOperationException("所选答卷尚未完成识读，请稍候重试。");
            if (batch.Sides == 2 && pages.Count(p => p.Side == "back") != 1)
                throw new InvalidOperationException("双面答卷缺面，无法执行覆盖。");
            var cand = Text(Json(front.RecognitionJson), "candidate_number");
            var expectedLen = OnlineWorkspace.CandidateLength(batch.TemplateJson);
            if (!OnlineWorkspace.ValidCandidateNumber(cand, expectedLen))
                throw new InvalidOperationException("所选答卷准考证号未填清或位数不符，请先更正考号。");
            if (!seenCandidates.Add(cand))
                throw new InvalidOperationException($"准考证号 {cand} 重复选择了多张，请只保留一张用于覆盖。");
            var name = rosterNames.TryGetValue(cand, out var entry) ? entry.Name : "";
            selectedBatches.Add((batch, cand, name));
        }

        var selectedIdSet = selectedBatches.Select(x => x.Batch.Id).ToHashSet(StringComparer.Ordinal);
        var localDupMap = new Dictionary<string, List<(BatchRow Batch, string[] PageIds)>>(StringComparer.Ordinal);
        foreach (var b in allGroupBatches)
        {
            if (selectedIdSet.Contains(b.Id) || b.Status == "paired") continue;
            var activePages = _queue.Pages(b.Id).Where(p => p.Status != "excluded" && !p.Admitted).ToArray();
            if (activePages.Length == 0) continue;
            foreach (var front in activePages.Where(p => p.Side == "front" && p.RecognitionJson != "{}"))
            {
                var cand = Text(Json(front.RecognitionJson), "candidate_number");
                if (!seenCandidates.Contains(cand)) continue;
                var linkedIds = activePages
                    .Where(p => b.CaptureMode == "duplex" ? p.Sequence == front.Sequence : p.CaptureId == front.CaptureId)
                    .Select(p => p.CaptureId)
                    .ToArray();
                if (linkedIds.Length == 0) continue;
                if (!localDupMap.TryGetValue(cand, out var list))
                    localDupMap[cand] = list = new();
                list.Add((b, linkedIds));
            }
        }

        var serverStatusByCandidate = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        var groupFrozen = false;
        if (_online && !_recoveryOnly && !_revoked && _api is { LoggedIn: true })
        {
            var resp = await _api.Post(
                $"scanner/groups/{groupId}/overwrite-check",
                new { candidate_numbers = selectedBatches.Select(x => x.Candidate).ToArray() },
                cancel);
            groupFrozen = resp.TryGetProperty("frozen", out var fEl) && fEl.ValueKind == JsonValueKind.True;
            if (resp.TryGetProperty("items", out var itemsEl) && itemsEl.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in itemsEl.EnumerateArray())
                {
                    var c = Text(item, "candidate_number");
                    if (c.Length > 0) serverStatusByCandidate[c] = item.Clone();
                }
            }
        }

        var planItems = new List<OverwritePlanItem>(selectedBatches.Count);
        foreach (var (batch, cand, localName) in selectedBatches)
        {
            var status = "none";
            var hasMarks = false;
            var markCount = 0;
            var otherGroupName = "";
            var stuName = localName;
            if (serverStatusByCandidate.TryGetValue(cand, out var info))
            {
                status = Text(info, "status", "none");
                hasMarks = info.TryGetProperty("has_marks", out var hm) && hm.ValueKind == JsonValueKind.True;
                markCount = info.TryGetProperty("mark_count", out var mc) && mc.ValueKind == JsonValueKind.Number ? mc.GetInt32() : 0;
                otherGroupName = Text(info, "other_group_name");
                var srvName = Text(info, "student_name");
                if (srvName.Length > 0) stuName = srvName;
            }
            var localDups = localDupMap.GetValueOrDefault(cand) ?? new List<(BatchRow Batch, string[] PageIds)>();
            var canOverwrite = !groupFrozen && status != "other_group" && (status == "same_group" || localDups.Count > 0);
            planItems.Add(new OverwritePlanItem(batch.Id, batch, cand, stuName, status, hasMarks, markCount, otherGroupName, localDups, canOverwrite));
        }
        return (groupFrozen, planItems);
    }

    private async Task<object> CheckDuplicateOverwriteAsync(JsonElement args)
    {
        if (Capturing || Processing || _revoked)
            throw new InvalidOperationException("请先停止采集并等待后台识读完成后核对覆盖。");
        var groupId = Text(args, "group_id");
        var batchIds = args.TryGetProperty("batch_ids", out var bids) && bids.ValueKind == JsonValueKind.Array
            ? bids.EnumerateArray().Select(v => v.GetString() ?? "").Where(s => s.Length > 0).ToArray()
            : Array.Empty<string>();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
        timeout.CancelAfter(TimeSpan.FromSeconds(15));
        var (frozen, items) = await BuildDuplicateOverwritePlanAsync(groupId, batchIds, timeout.Token);
        return new
        {
            group_id = groupId,
            frozen,
            online = _online && !_recoveryOnly && _api is { LoggedIn: true },
            has_scored = items.Any(i => i.HasMarks),
            has_other_group_conflict = items.Any(i => i.ServerStatus == "other_group"),
            local_exclude_count = items.Sum(i => i.LocalDuplicatesToExclude.Count),
            items = items.Select(i => new
            {
                batch_id = i.BatchId,
                candidate_number = i.CandidateNumber,
                student_name = i.StudentName,
                server_status = i.ServerStatus,
                has_marks = i.HasMarks,
                mark_count = i.MarkCount,
                other_group_name = i.OtherGroupName,
                local_duplicate_count = i.LocalDuplicatesToExclude.Count,
                can_overwrite = i.CanOverwrite,
            }).ToArray(),
        };
    }

    private async Task<object> ExecuteDuplicateOverwriteAsync(JsonElement args)
    {
        if (Capturing || Processing || _revoked || _batchJobTask is { IsCompleted: false })
            throw new InvalidOperationException("请等待当前扫描或批量操作完成后再执行覆盖。");
        var groupId = Text(args, "group_id");
        var scopeKey = Text(args, "scope_key");
        var confirmInvalidateMarks = args.TryGetProperty("confirm_invalidate_marks", out var cim) && cim.ValueKind == JsonValueKind.True;
        var reason = Text(args, "reason").Trim();
        if (reason.Length == 0) reason = "扫描端重复扫描确认覆盖";
        var batchIds = args.TryGetProperty("batch_ids", out var bids) && bids.ValueKind == JsonValueKind.Array
            ? bids.EnumerateArray().Select(v => v.GetString() ?? "").Where(s => s.Length > 0).ToArray()
            : Array.Empty<string>();

        if (!await _uploadGate.WaitAsync(0, _lifetime.Token))
            throw new InvalidOperationException("上传通道正忙，请稍后重试。");
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
            timeout.CancelAfter(TimeSpan.FromMinutes(3));
            var (frozen, items) = await BuildDuplicateOverwritePlanAsync(groupId, batchIds, timeout.Token);
            if (frozen)
                throw new InvalidOperationException("当前题卡成绩已发布，须先在管理后台发起成绩复核后才能覆盖。");
            var crossConflict = items.FirstOrDefault(i => i.ServerStatus == "other_group");
            if (crossConflict is not null)
                throw new InvalidOperationException($"准考证号 {crossConflict.CandidateNumber} 在同科目其他题卡（{crossConflict.OtherGroupName}）已有答卷，按异常卷处理，不可覆盖。");
            if (items.Any(i => i.HasMarks) && !confirmInvalidateMarks)
                throw new InvalidOperationException("所选覆盖答卷中已有教师主观题评分，须二次确认作废旧评分后再执行覆盖。");
            var needsServer = items.Any(i => i.ServerStatus == "same_group");
            var isOnline = _online && !_recoveryOnly && _api is { LoggedIn: true };
            if (needsServer && !isOnline)
                throw new InvalidOperationException("请连接服务器后再覆盖云端已有答卷。");

            var excludedLocalCount = 0;
            foreach (var item in items)
            {
                foreach (var (dupBatch, dupPageIds) in item.LocalDuplicatesToExclude)
                {
                    var dupPages = _queue.Pages(dupBatch.Id).Where(p => dupPageIds.Contains(p.CaptureId)).ToArray();
                    var hasRemote = dupPages.Any(p => p.CloudReceived) || (_remoteGroups.TryGetValue(dupBatch.GroupId, out var snap) && snap.Batches.ContainsKey(dupBatch.Id));
                    if (hasRemote)
                    {
                        if (!isOnline) throw new InvalidOperationException("请连接服务器后删除已上传的旧重复扫描页。");
                        await _api!.Post($"scanner/batches/{dupBatch.Id}/exclude", new { page_ids = dupPageIds, reason = "重复扫描确认覆盖，自动删除旧扫描记录" }, timeout.Token);
                    }
                    _queue.DeletePages(dupBatch.Id, dupPageIds);
                    excludedLocalCount++;
                }
            }

            var overwrittenCount = 0;
            var results = new List<object>();
            foreach (var item in items)
            {
                var markOv = item.ServerStatus == "same_group";
                _queue.PrepareOverwriteBatch(item.Batch, markOv);
                var refreshed = _queue.FindBatch(item.BatchId, _server, groupId) ?? item.Batch;
                var pages = _queue.Pages(refreshed.Id);
                if (isOnline)
                {
                    var ok = await UploadReadyBatchAsync(
                        _api!,
                        refreshed,
                        pages,
                        normalOnly: false,
                        timeout.Token,
                        () => { },
                        confirmOnly: false,
                        uploadLimiter: null,
                        overwriteExisting: markOv,
                        overwriteCandidates: markOv ? new[] { item.CandidateNumber } : null,
                        confirmInvalidateMarks: confirmInvalidateMarks,
                        overwriteReason: reason);
                    if (!ok) throw new InvalidOperationException($"准考证号 {item.CandidateNumber} 覆盖入库未完成，请刷新核对。");
                    overwrittenCount++;
                    results.Add(new { batch_id = item.BatchId, candidate_number = item.CandidateNumber, status = "overwritten" });
                }
                else
                {
                    results.Add(new { batch_id = item.BatchId, candidate_number = item.CandidateNumber, status = "ready_local" });
                }
            }

            if (isOnline && _project.Length > 0)
            {
                try { await FetchProjectPackageAsync(_project); } catch { }
                try { await SyncGroupAsync(groupId, force: true, targetScopeKey: scopeKey.Length > 0 ? scopeKey : null); } catch { }
            }
            Notify(overwrittenCount > 0
                ? $"已覆盖入库 {overwrittenCount} 张答卷" + (excludedLocalCount > 0 ? $"（自动排除旧重扫 {excludedLocalCount} 张）" : "") + "。"
                : $"已保留当前答卷并自动排除 {excludedLocalCount} 张旧重扫记录。");
            Changed?.Invoke();
            return new { overwritten_count = overwrittenCount, excluded_local_count = excludedLocalCount, items = results };
        }
        finally
        {
            _uploadGate.Release();
        }
    }
}
