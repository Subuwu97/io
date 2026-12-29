const {test}=require('node:test');const assert=require('node:assert/strict');const express=require('express');const {DatabaseSync}=require('node:sqlite');
const {registerLibraryActions,discussionContent}=require('../server/library-actions');
async function fixture(t){const db=new DatabaseSync(':memory:');db.exec(`PRAGMA foreign_keys=ON;CREATE TABLE accounts(id TEXT PRIMARY KEY,username TEXT);INSERT INTO accounts VALUES('a','Alice'),('b','Bob'),('admin','Administrator');CREATE TABLE profiles(id TEXT PRIMARY KEY,account_id TEXT REFERENCES accounts(id),is_kids INTEGER);INSERT INTO profiles VALUES('p','a',0),('q','b',0),('kid','a',1);CREATE TABLE my_list(profile_id TEXT REFERENCES profiles(id),item_type TEXT,item_id TEXT,PRIMARY KEY(profile_id,item_type,item_id));INSERT INTO my_list VALUES('p','anime','s');`);
  const show={id:'s',title:'Show',rating:'PG',groups:[{episodes:[{relPath:'01.mp4'}]}]},manga={id:'m',title:'Book',rating:'PG',chapters:[{name:'Chapter 1'},{name:'Chapter 2'}]},library={getShow:id=>id==='s'?show:id==='adult'?{...show,id:'adult',rating:'Rx'}:null,getManga:id=>id==='m'?manga:null};
  const app=express();app.use(express.json());const requireAuth=(req,res)=>{const id=req.headers['x-user'];if(!['a','b','admin'].includes(id)){res.status(401).end();return null;}return{id,username:id,role:id==='admin'?'admin':'user'};};
  const options={db,requireAuth,getLibrary:()=>library};registerLibraryActions(app,options);registerLibraryActions(express(),options);
  require('../server/episode-discussions')(app,{db,requireAuth,getShow:id=>discussionContent(library,id)});
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(async()=>{await new Promise(r=>server.close(r));db.close();});
  const request=(user,path,method='GET',body,origin)=>fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers:{'Content-Type':'application/json',...(user?{'x-user':user}:{}),...(origin?{Origin:origin}:{})},...(body?{body:JSON.stringify(body)}:{})});return{db,request};}
test('list migration preserves entries and statuses enforce ownership, title identity and child restrictions',async t=>{const {request}=await fixture(t);assert.equal((await request(null,'/api/profiles/p/list-status')).status,401);let result=await(await request('a','/api/profiles/p/list-status')).json();assert.deepEqual(result,{myList:['anime:s'],listStatuses:{'anime:s':'planned'}});
  assert.equal((await request('b','/api/profiles/p/list-status','PUT',{itemId:'s',itemType:'anime',status:'completed'})).status,403);
  assert.equal((await request('a','/api/profiles/kid/list-status','PUT',{itemId:'adult',itemType:'anime',status:'planned'})).status,404);
  assert.equal((await request('a','/api/profiles/p/list-status','PUT',{itemId:'missing',itemType:'anime',status:'planned'})).status,404);
  for(const status of ['in_progress','completed','dropped']){const r=await request('a','/api/profiles/p/list-status','PUT',{itemId:'s',itemType:'anime',status});assert.equal(r.status,200);assert.equal((await r.json()).listStatuses['anime:s'],status);}
  assert.equal((await request('a','/api/profiles/p/list-status','PUT',{itemId:'s',itemType:'anime',status:'invented'})).status,400);
  await request('a','/api/profiles/p/list-status','PUT',{itemId:'s',itemType:'anime',status:null});assert.deepEqual((await(await request('a','/api/profiles/p/list-status')).json()).myList,[]);
});
test('requests are private, duplicate-resistant, quota-bound, cancellable and audited when reviewed',async t=>{const {request,db}=await fixture(t);const create=title=>request('a','/api/library-actions/requests','POST',{title,kind:'series',note:'Please add this'});
  const one=await(await create('First title')).json();assert.equal((await create(' FIRST   TITLE ')).status,409);await create('Second title');await create('Third title');assert.equal((await create('Fourth title')).status,409);
  assert.equal((await(await request('b','/api/library-actions/requests')).json()).items.length,0);assert.equal((await request('b','/api/library-actions/requests/'+one.id+'/cancel','POST',{})).status,409);
  assert.equal((await request('a','/api/admin/library-actions/requests')).status,403);
  assert.equal((await request('admin','/api/admin/library-actions/requests/'+one.id,'PUT',{status:'fulfilled',reply:'Added to the library'})).status,200);assert.equal(db.prepare('SELECT COUNT(*) n FROM library_action_audit').get().n,1);assert.equal((await create('Fourth title')).status,201);
  assert.equal((await request('admin','/api/admin/library-actions/requests/'+one.id,'PUT',{status:'approved'})).status,409);
  const items=(await(await request('a','/api/library-actions/requests')).json()).items;assert.equal(items.find(i=>i.id===one.id).reply,'Added to the library');const pending=items.find(i=>i.status==='pending');await request('a','/api/library-actions/requests/'+pending.id+'/cancel','POST',{});assert.equal((await request('admin','/api/admin/library-actions/requests/'+pending.id,'PUT',{status:'approved'})).status,409);
});
test('media reports validate episodes, stay private and can be reviewed without losing audit history',async t=>{const {request,db}=await fixture(t);const body={itemId:'s',itemType:'anime',episode:'01.mp4',category:'audio',message:'The audio is missing'};
  assert.equal((await request('a','/api/library-actions/reports','POST',{...body,episode:'foreign.mp4'})).status,404);assert.equal((await request('a','/api/library-actions/reports','POST',body,'https://hostile.example')).status,403);
  assert.equal((await request('a','/api/library-actions/reports','POST',{...body,profileId:'q'})).status,403);
  assert.equal((await request('a','/api/library-actions/reports','POST',{...body,itemId:'adult',profileId:'kid'})).status,404);
  const r=await request('a','/api/library-actions/reports','POST',body);assert.equal(r.status,201);const {id}=await r.json();assert.equal((await request('a','/api/library-actions/reports','POST',body)).status,409);assert.equal((await(await request('b','/api/library-actions/reports')).json()).length,0);
  assert.equal((await request('b','/api/admin/library-actions/reports/'+id,'PUT',{status:'resolved'})).status,403);await request('admin','/api/admin/library-actions/reports/'+id,'PUT',{status:'resolved',reply:'Replaced audio'});assert.equal((await(await request('a','/api/library-actions/reports')).json())[0].status,'resolved');assert.equal(db.prepare('SELECT COUNT(*) n FROM library_action_audit').get().n,1);
});
test('reader preferences persist per profile, reject invalid values and chapter discussions stay separated',async t=>{const {request}=await fixture(t);const url='/api/profiles/p/reader-preferences';assert.equal((await request('b',url)).status,403);const prefs={layout:'webtoon',direction:'ltr',fit:'width',zoom:150};assert.equal((await request('a',url,'PUT',prefs)).status,200);assert.deepEqual(await(await request('a',url)).json(),prefs);assert.equal((await request('a',url,'PUT',{...prefs,zoom:999})).status,400);
  const base='/api/discussions/manga%3Am';const post=await request('a',base,'POST',{episode:'Chapter 1',text:'Chapter-specific discussion'});assert.equal(post.status,201);assert.equal((await(await request('b',base+'?episode=Chapter%202')).json()).length,0);assert.equal((await(await request('b',base+'?episode=Chapter%201')).json()).length,1);assert.equal((await request('b',base,'POST',{episode:'Missing',text:'Not valid'})).status,404);
});

test('profile writes behind TLS termination require same-origin browser metadata or an explicit origin', async t => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE my_list(profile_id TEXT, item_type TEXT, item_id TEXT)');
  const app = express();
  let configured = '';
  registerLibraryActions(app, {db, publicOrigin: () => configured});
  app.post('/api/profiles', (req, res) => res.sendStatus(201));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => {server.close(); db.close();});
  const target = 'http://127.0.0.1:' + server.address().port;
  const external = 'https://media.example:7447';
  async function post(origin, site) {
    const headers = {Origin: origin};
    if (site) headers['Sec-Fetch-Site'] = site;
    const r = await fetch(target + '/api/profiles', {method:'POST', headers});
    await r.text();
    return r.status;
  }
  assert.equal(await post(target), 201);
  assert.equal(await post(external, 'same-origin'), 201);
  for (const site of [undefined, 'cross-site', 'same-site', 'none'])
    assert.equal(await post(external, site), 403);
  for (const origin of ['null', 'https://', external + '/path', 'http://media.example'])
    assert.equal(await post(origin, 'same-origin'), 403);
  configured = external;
  assert.equal(await post(external), 201);
  assert.equal(await post('https://other.example', 'same-origin'), 403);
});
