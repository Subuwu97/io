const {randomUUID}=require('node:crypto');
const LIST_STATUSES=['planned','in_progress','completed','dropped'];
function registerLibraryActions(app,{db,requireAuth,getLibrary,publicOrigin=()=>'',now=Date.now}){
  const columns=new Set(db.prepare('PRAGMA table_info(my_list)').all().map(c=>c.name));
  if(!columns.has('status'))db.exec("ALTER TABLE my_list ADD COLUMN status TEXT NOT NULL DEFAULT 'planned'");
  db.exec(`CREATE TABLE IF NOT EXISTS title_requests(id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,title TEXT NOT NULL,title_key TEXT NOT NULL,kind TEXT NOT NULL,note TEXT NOT NULL,status TEXT NOT NULL,reply TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS title_request_owner ON title_requests(account_id,status);
    CREATE TABLE IF NOT EXISTS media_reports(id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,item_id TEXT NOT NULL,item_type TEXT NOT NULL,title TEXT NOT NULL,episode TEXT NOT NULL,category TEXT NOT NULL,message TEXT NOT NULL,status TEXT NOT NULL,reply TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS media_report_queue ON media_reports(status,created_at);
    CREATE TABLE IF NOT EXISTS library_action_audit(id TEXT PRIMARY KEY,actor_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,kind TEXT NOT NULL,item_id TEXT NOT NULL,old_status TEXT NOT NULL,new_status TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS reader_preferences(profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,layout TEXT NOT NULL,direction TEXT NOT NULL,fit TEXT NOT NULL,zoom INTEGER NOT NULL);`);
  app.use(['/api/library-actions','/api/admin/library-actions','/api/profiles'], (req,res,next) => {
    const origin = req.headers.origin;
    if (!origin || ['GET','HEAD','OPTIONS'].includes(req.method)) return next();
    const configured = publicOrigin();
    if (origin === req.protocol + '://' + req.get('host') || origin === configured) return next();

    // TLS termination can rewrite both Host and protocol. Fetch Metadata
    // describes the browser's original request, before proxy rewriting.
    if (req.baseUrl === '/api/profiles' && !configured && req.protocol === 'http' &&
        req.get('Sec-Fetch-Site') === 'same-origin' && origin.startsWith('https://')) {
      if (URL.canParse(origin) && new URL(origin).origin === origin) return next();
    }
    return res.status(403).json({error:'Request origin is not allowed'});
  });
  function admin(req,res){const a=requireAuth(req,res);if(a&&a.role!=='admin'){res.status(403).json({error:'Administrator access required'});return null;}return a;}
  function profile(req,res,a){if(!a)return null;const p=db.prepare('SELECT * FROM profiles WHERE id=? AND account_id=?').get(req.params.id,a.id);if(!p)res.status(403).json({error:'Profile not available'});return p;}
  const item=(type,id)=>type==='anime'?getLibrary().getShow(id):type==='manga'?getLibrary().getManga(id):null;
  const text=(v,max)=>typeof v==='string'&&v.trim().length<=max?v.trim():null;
  const stamp=()=>new Date(now()).toISOString();const rates=new Map();
  function rate(req,res,kind,max){const key=kind+':'+req.id,clock=now(),r=rates.get(key);if(!r||clock-r.at>=3600000)rates.set(key,{at:clock,n:1});else if(++r.n>max){res.status(429).json({error:'Please wait before submitting another item'});return false;}if(rates.size>5000)for(const [k,v]of rates){if(clock-v.at>=3600000||rates.size>5000)rates.delete(k);}return true;}
  function list(id){const rows=db.prepare('SELECT item_type,item_id,status FROM my_list WHERE profile_id=?').all(id);return{myList:rows.map(r=>`${r.item_type}:${r.item_id}`),listStatuses:Object.fromEntries(rows.map(r=>[`${r.item_type}:${r.item_id}`,r.status]))};}
  app.get('/api/profiles/:id/list-status',(req,res)=>{const a=requireAuth(req,res);if(profile(req,res,a))res.json(list(req.params.id));});
  app.put('/api/profiles/:id/list-status',(req,res)=>{const a=requireAuth(req,res),p=profile(req,res,a);if(!p)return;const {itemId,itemType,status}=req.body||{};
    if(typeof itemId!=='string'||itemId.length>300||!['anime','manga'].includes(itemType)||(status!==null&&!LIST_STATUSES.includes(status)))return res.status(400).json({error:'Choose a valid title and list status'});
    if(status===null)db.prepare('DELETE FROM my_list WHERE profile_id=? AND item_type=? AND item_id=?').run(p.id,itemType,itemId);
    else{const title=item(itemType,itemId);if(!title||((p.is_kids||a.adultContentAllowed===false)&&/(rx|hentai|x-rated|^r\+|^r -|^r$|nc-17|18\+)/i.test(title.rating||'')))return res.status(404).json({error:'Title not available to this profile'});
      db.prepare('INSERT INTO my_list(profile_id,item_type,item_id,status) VALUES(?,?,?,?) ON CONFLICT(profile_id,item_type,item_id) DO UPDATE SET status=excluded.status').run(p.id,itemType,itemId,status);}
    res.json(list(p.id));});
  const defaults={layout:'single',direction:'rtl',fit:'screen',zoom:100};
  app.get('/api/profiles/:id/reader-preferences',(req,res)=>{const a=requireAuth(req,res);if(profile(req,res,a)){const row=db.prepare('SELECT layout,direction,fit,zoom FROM reader_preferences WHERE profile_id=?').get(req.params.id);res.json(row||defaults);}});
  app.put('/api/profiles/:id/reader-preferences',(req,res)=>{const a=requireAuth(req,res),p=profile(req,res,a);if(!p)return;const {layout,direction,fit,zoom}=req.body||{};if(!['single','double','webtoon'].includes(layout)||!['rtl','ltr'].includes(direction)||!['screen','width'].includes(fit)||!Number.isInteger(zoom)||zoom<50||zoom>200)return res.status(400).json({error:'Invalid reader preferences'});db.prepare('INSERT INTO reader_preferences VALUES(?,?,?,?,?) ON CONFLICT(profile_id) DO UPDATE SET layout=excluded.layout,direction=excluded.direction,fit=excluded.fit,zoom=excluded.zoom').run(p.id,layout,direction,fit,zoom);res.json({layout,direction,fit,zoom});});
  app.get('/api/library-actions/requests',(req,res)=>{const a=requireAuth(req,res);if(!a)return;res.json({items:db.prepare('SELECT * FROM title_requests WHERE account_id=? ORDER BY created_at DESC,id DESC LIMIT 200').all(a.id),limit:3,used:db.prepare("SELECT COUNT(*) n FROM title_requests WHERE account_id=? AND status IN ('pending','approved')").get(a.id).n});});
  app.post('/api/library-actions/requests',(req,res)=>{const a=requireAuth(req,res);if(!a)return;const title=text(req.body?.title,160),note=text(req.body?.note||'',1000),kind=req.body?.kind;if(!title||title.length<2||note===null||!['series','movie','manga'].includes(kind))return res.status(400).json({error:'Enter a title, format and a note up to 1,000 characters'});if(!rate(a,res,'request',10))return;
    if(db.prepare("SELECT COUNT(*) n FROM title_requests WHERE account_id=? AND status IN ('pending','approved')").get(a.id).n>=3)return res.status(409).json({error:'All three request slots are in use'});
    const key=title.normalize('NFKC').toLowerCase().replace(/\s+/g,' ');if(db.prepare("SELECT id FROM title_requests WHERE account_id=? AND title_key=? AND kind=? AND status IN ('pending','approved')").get(a.id,key,kind))return res.status(409).json({error:'You already have an active request for this title'});
    const id=randomUUID(),at=stamp();db.prepare("INSERT INTO title_requests(id,account_id,title,title_key,kind,note,status,created_at,updated_at) VALUES(?,?,?,?,?,?,'pending',?,?)").run(id,a.id,title,key,kind,note,at,at);res.status(201).json({id});});
  app.post('/api/library-actions/requests/:id/cancel',(req,res)=>{const a=requireAuth(req,res);if(!a)return;const result=db.prepare("UPDATE title_requests SET status='cancelled',updated_at=? WHERE id=? AND account_id=? AND status='pending'").run(stamp(),req.params.id,a.id);if(!result.changes)return res.status(409).json({error:'Only your pending requests can be cancelled'});res.json({ok:true});});
  app.get('/api/library-actions/reports',(req,res)=>{const a=requireAuth(req,res);if(a)res.json(db.prepare('SELECT * FROM media_reports WHERE account_id=? ORDER BY created_at DESC,id DESC LIMIT 200').all(a.id));});
  app.post('/api/library-actions/reports',(req,res)=>{const a=requireAuth(req,res);if(!a)return;const {itemId,itemType,category}=req.body||{},episode=text(req.body?.episode||'',1000),message=text(req.body?.message,2000),title=typeof itemId==='string'&&item(itemType,itemId);
    if(req.body?.profileId!==undefined&&typeof req.body.profileId!=='string')return res.status(400).json({error:'Invalid profile'});
    const p=req.body?.profileId&&db.prepare('SELECT * FROM profiles WHERE id=? AND account_id=?').get(req.body.profileId,a.id);
    if(req.body?.profileId&&!p)return res.status(403).json({error:'Profile not available'});
    if(title&&(a.adultContentAllowed===false||p?.is_kids)&&/(rx|hentai|x-rated|^r\+|^r -|^r$|nc-17|18\+)/i.test(title.rating||''))return res.status(404).json({error:'Title not available to this profile'});
    if(!title||episode===null||!message||message.length<3||!['playback','audio','subtitles','metadata','other'].includes(category))return res.status(400).json({error:'Choose a title, issue type and a description of 3–2,000 characters'});
    if(episode&&!(itemType==='anime'?(title.groups||[]).some(g=>g.episodes.some(e=>e.relPath===episode)):(title.chapters||[]).some(c=>c.name===episode)))return res.status(404).json({error:'Episode or chapter not found'});
    if(!rate(a,res,'report',20))return;
    if(db.prepare("SELECT id FROM media_reports WHERE account_id=? AND item_id=? AND item_type=? AND episode=? AND category=? AND status IN ('open','investigating')").get(a.id,itemId,itemType,episode,category))return res.status(409).json({error:'An active report for this issue already exists'});
    const id=randomUUID(),at=stamp();db.prepare("INSERT INTO media_reports(id,account_id,item_id,item_type,title,episode,category,message,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'open',?,?)").run(id,a.id,itemId,itemType,title.title,episode,category,message,at,at);res.status(201).json({id});});
  for(const [kind,table,statuses]of [['requests','title_requests',['pending','approved','declined','fulfilled']],['reports','media_reports',['open','investigating','resolved','dismissed']]]){
    app.get('/api/admin/library-actions/'+kind,(req,res)=>{if(!admin(req,res))return;const status=req.query.status;if(status!==undefined&&!statuses.includes(status))return res.status(400).json({error:'Invalid queue status'});res.json(db.prepare(`SELECT t.*,a.username FROM ${table} t JOIN accounts a ON a.id=t.account_id ${status?'WHERE t.status=?':''} ORDER BY t.created_at DESC,t.id DESC LIMIT 500`).all(...(status?[status]:[])));});
    app.put('/api/admin/library-actions/'+kind+'/:id',(req,res)=>{const a=admin(req,res);if(!a)return;const reply=text(req.body?.reply||'',1000),status=req.body?.status;if(reply===null||!statuses.includes(status))return res.status(400).json({error:'Choose a valid status and reply'});const old=db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(req.params.id);if(!old)return res.status(404).json({error:'Item not found'});
      if(old.status==='cancelled')return res.status(409).json({error:'This request was cancelled by its owner'});
      if(kind==='requests'&&['pending','approved'].includes(status)&&!['pending','approved'].includes(old.status)&&db.prepare("SELECT COUNT(*) n FROM title_requests WHERE account_id=? AND status IN ('pending','approved')").get(old.account_id).n>=3)return res.status(409).json({error:'The requester has no free request slots'});
      db.exec('BEGIN');try{db.prepare(`UPDATE ${table} SET status=?,reply=?,updated_at=? WHERE id=?`).run(status,reply,stamp(),old.id);db.prepare('INSERT INTO library_action_audit VALUES(?,?,?,?,?,?,?)').run(randomUUID(),a.id,kind,old.id,old.status,status,stamp());db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}res.json({ok:true});});
  }
}
function discussionContent(library,id){if(!id.startsWith('manga:'))return library.getShow(id);const manga=library.getManga(id.slice(6));return manga?{title:manga.title,groups:[{episodes:manga.chapters.map(c=>({relPath:c.name}))}]}:null;}
module.exports={registerLibraryActions,LIST_STATUSES,discussionContent};
