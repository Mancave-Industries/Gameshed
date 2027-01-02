const $=id=>document.getElementById(id);
const e=(tag,text,cls)=>{const x=document.createElement(tag);if(text!=null)x.textContent=text;if(cls)x.className=cls;return x;};
const link=(text,url)=>{const a=e('a',text,'button quiet-button');a.href=url;a.target='_blank';a.rel='noopener noreferrer';return a;};
const labels={pass:'Healthy checks',warn:'Attention',fail:'Failed check',unknown:'Unverified',held:'Paused',development:'In development'};
const badge=status=>e('span',labels[status]||status,'digital-badge '+status);
let data=null,issuesOnly=false;
function render(){
  const entries=data.entries;
  const summary=$('digital-summary');summary.hidden=false;summary.replaceChildren();
  for(const [label,n] of [['Healthy',entries.filter(p=>p.status==='pass').length],['Attention',entries.filter(p=>['warn','fail'].includes(p.status)).length],['Unverified',entries.filter(p=>p.status==='unknown').length],['Held / building',entries.filter(p=>['held','development'].includes(p.status)).length]]){
    const tile=e('div',null,'digital-tile');tile.append(e('strong',n),e('span',label,'muted small'));summary.append(tile);
  }
  const daily=entries.find(x=>x.daily)?.daily;
  if(daily){
    $('digital-daily').hidden=false;const area=$('digital-reserve');area.replaceChildren();
    const card=e('article',null,'digital-card');const heading=e('div',null,'digital-heading');heading.append(e('h3','QUYPTICK · hopper'),badge(daily.reserve===null?'unknown':daily.reserve<30?'warn':'pass'));card.append(heading);
    card.append(e('strong',daily.reserve===null?'Unverified':daily.reserve+' future puzzles','digital-big'),e('p','Minimum 30 · target 42','muted'));
    if(daily.reserve!==null){const meter=e('progress');meter.value=Math.min(daily.reserve,42);meter.max=42;meter.setAttribute('aria-label','Puzzle reserve against target');card.append(meter,e('p','Scheduled through '+daily.through+' · '+daily.archive+' archive dates','small'));if(daily.reserve<30)card.append(e('p',(30-daily.reserve)+' more needed to reach minimum.','digital-warning'));}
    card.append(e('p','UK date: '+daily.today+' · calendar and sample grid checks','muted small'));area.append(card);
  }
  const list=$('digital-products');list.replaceChildren();
  const shown=entries.filter(p=>!issuesOnly||['warn','fail','unknown'].includes(p.status));
  if(!shown.length)list.append(e('p','No issues in the latest checks.','muted'));
  for(const p of shown){
    const card=e('article',null,'digital-card');const header=e('div',null,'digital-heading');header.append(e('h3',p.name),badge(p.status));card.append(header);
    if(p.note)card.append(e('p',p.note,'muted small'));
    for(const c of p.checks){const row=e('div',null,'digital-check');const top=e('div',null,'digital-heading');top.append(e('strong',c.label,'small'),badge(c.status));row.append(top,e('p',c.detail,'muted small'));if(c.at)row.append(e('p',new Date(c.at).toLocaleString('en-GB',{timeZone:'Europe/London'})+' UK','muted small'));if(c.url)row.append(link('Run evidence',c.url));card.append(row);}
    const links=e('div',null,'digital-links');if(p.url)links.append(link('Open product',p.url));links.append(link('Repository',p.repoUrl));card.append(links);list.append(card);
  }
}
async function load(){
  const button=$('digital-refresh');button.disabled=true;$('digital-freshness').textContent='Checking live evidence…';
  try{
    const res=await fetch('/api/digital-health',{cache:'no-store'});
    if(res.status===401){$('digital-freshness').replaceChildren(e('span','Sign in to Alfred to view digital operations. '),link('Open Alfred','/'));return;}
    if(!res.ok)throw Error('Check unavailable');
    data=await res.json();render();
    $('digital-freshness').textContent='Checked '+new Date(data.checkedAt).toLocaleString('en-GB',{timeZone:'Europe/London'})+' UK';
  }catch{$('digital-freshness').textContent=data?'Refresh failed — showing previous results, not current.':'Checks unavailable. Try again.';}finally{button.disabled=false;}
}
$('digital-refresh').addEventListener('click',load);
$('digital-filter').addEventListener('click',event=>{issuesOnly=!issuesOnly;event.currentTarget.setAttribute('aria-pressed',String(issuesOnly));event.currentTarget.textContent=issuesOnly?'All products':'Issues only';if(data)render();});
load();
