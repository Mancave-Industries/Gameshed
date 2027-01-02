// Fixed, reviewed targets. No user-supplied URLs, credentials or paid calls.
const org='Mancave-Industries';
const gh=repo=>'https://github.com/'+org+'/'+repo;
export const products=[
  {id:'quyptick',name:'QUYPTICK',repo:'Quyptick',url:'https://mancaveindustries.store/Quyptick/',marker:/QUYPTICK/i,kind:'daily'},
  {id:'shed',name:'Game Shed',repo:'Gameshed',url:'https://mancaveindustries.store/Gameshed/',marker:/game\s*shed/i,kind:'hub'},
  {id:'wordstrike',name:'Word Strike',repo:'WordStrike',url:'https://mancave-industries.github.io/WordStrike/',marker:/word\s*strike/i,kind:'game'},
  {id:'sumlok',name:'SUM(−)LOK',repo:'sum---lok-',url:'https://mancave-industries.github.io/sum---lok-/',marker:/sum|lok/i,kind:'game'},
  {id:'mci',name:'ManCave Industries',repo:'MANCAVE-INDUSTRIES.github.io',url:'https://mancaveindustries.store/',marker:/mancave/i,kind:'site'},
  {id:'deceivers',name:'Deceivers',repo:'Deceivers',kind:'held',note:'Hidden from Game Shed by Mark on 1 January.'},
  {id:'murder',name:'Murder Case Investigation',repo:'MCI_Muder_Case_Investigation-',kind:'held',note:'Hidden from Game Shed by Mark on 1 January.'},
  {id:'science',name:'Science Buddy',repo:'Science_Budy',kind:'development',note:'Release URL not verified; consult repository and release evidence.'},
  {id:'songbook',name:'Risk Assessment Songbook',repo:'risk-assessment-songbook',kind:'development',note:'Release URL not verified; consult repository.'},
];
const dayAt=now=>new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/London',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
const plus=(day,n)=>new Date(Date.parse(day+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
const get=async (url,fetcher,asJson=false)=>{
  const response=await fetcher(url,{signal:AbortSignal.timeout(7000),redirect:'follow',cache:'no-store',headers:{Accept:asJson?'application/json':'text/html'}});
  if(!response.ok) throw new Error('HTTP '+response.status);
  return asJson?response.json():response.text();
};
const check=(label,status,detail)=>({label,status,detail});
async function page(p,fetcher){
  try{
    const html=await get(p.url,fetcher);
    // Title or page content marker, not merely a successful HTTP response.
    return p.marker.test(html)?check('Public page','pass','Page responded with expected content.'):check('Public page','fail','HTTP responded, but expected content was missing.');
  }catch(e){return check('Public page','fail',e.message.startsWith('HTTP ')?e.message:'Request failed or timed out.');}
}
export async function dailyHealth(p,today,fetcher){
  const load=(path)=>get(p.url+path+'?health='+today,fetcher,true);
  try{
    const [calendar,receipt]=await Promise.all([load('puzzles/daily.json'),load('release.json')]);
    const days=calendar.days;
    const valid=d=>days?.[d]?.standard==='q2-standard-'+d;
    if(!days||typeof days!=='object') throw new Error('Calendar unavailable');
    const archive=Object.keys(days).filter(d=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&d>='2027-01-01'&&d<=today&&valid(d)).sort();
    let reserve=0;
    while(reserve<3660&&valid(plus(today,reserve+1))) reserve++;
    const through=plus(today,reserve);
    const archiveComplete=archive.length>0&&archive[0]==='2027-01-01'&&archive.at(-1)===today&&archive.every((d,i)=>d===plus('2027-01-01',i));
    const verify=async day=>{
      try{const puzzle=await load('puzzles/q2-standard-'+day+'.json');return puzzle.id==='q2-standard-'+day&&puzzle.tier==='standard'&&Array.isArray(puzzle.entries)&&puzzle.entries.length===6;}catch{return false;}
    };
    const [current,first,last]=await Promise.all([valid(today)?verify(today):false,archive.length?verify(archive[0]):false,reserve?verify(through):false]);
    return {today,reserve,minimum:30,target:42,through,archive:archive.length,revision:typeof receipt.revision==='string'&&/^[a-f0-9]{40}$/.test(receipt.revision)?receipt.revision:null,
      checks:[check('Today’s puzzle',current?'pass':'fail',current?'Correct UK date and six entries available.':'Today’s expected grid unavailable.'),
        check('Content buffer',reserve>=30&&last?'pass':reserve>=30?'fail':'warn',reserve+' contiguous future dates; '+(last?'last grid sampled successfully.':'last grid not verified.')),
        check('Archive',archiveComplete&&first?'pass':'fail',archive.length+' dated entries; '+(first?'oldest grid sampled successfully.':'oldest grid not verified.'))]};
  }catch{return {today,reserve:null,minimum:30,target:42,through:null,archive:null,revision:null,checks:[check('Daily content','unknown','Unable to read the live calendar and receipt.')]};}
}
async function release(p,github,token){
  try{
    const result=await github(token,'/repos/'+org+'/'+p.repo+'/actions/runs?branch=main&per_page=1');
    const run=result.workflow_runs?.[0];
    if(!run)return {...check('Latest main Actions run','unknown','No run returned.'),url:gh(p.repo)+'/actions'};
    const status=run.status!=='completed'?'warn':run.conclusion==='success'?'pass':run.conclusion==='failure'?'fail':'unknown';
    return {...check('Latest main Actions run',status,[run.name,run.conclusion||run.status].filter(Boolean).join(' · ')),
      url:gh(p.repo)+'/actions/runs/'+(/^[0-9]+$/.test(String(run.id))?run.id:''),at:run.updated_at||null};
  }catch{return {...check('Latest main Actions run','unknown','Run evidence inaccessible with current permissions.'),url:gh(p.repo)+'/actions'};}
}
export async function digitalHealth({github,token,fetcher=fetch,now=new Date()}){
  const today=dayAt(now);
  // Runs only when the owner opens or refreshes the dashboard.
  const entries=await Promise.all(products.map(async p=>{
    const [site,ci,daily]=await Promise.all([p.url?page(p,fetcher):null,release(p,github,token),p.kind==='daily'?dailyHealth(p,today,fetcher):null]);
    const checks=[site,ci,...(daily?.checks||[])].filter(Boolean);
    const status=p.kind==='held'?'held':p.kind==='development'?'development':checks.some(c=>c.status==='fail')?'fail':checks.some(c=>c.status==='warn')?'warn':checks.some(c=>c.status==='unknown')?'unknown':'pass';
    return {id:p.id,name:p.name,kind:p.kind,status,url:p.url||null,repoUrl:gh(p.repo),note:p.note||null,checks,daily};
  }));
  return {checkedAt:now.toISOString(),today,entries};
}
