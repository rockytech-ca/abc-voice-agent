/**
 * A stand-in for ARI's booking widget, for automated tests only.
 * It is NOT ARI's real markup: it's a generic Step-by-Step wizard (service -> date -> time -> details)
 * embedded cross-origin in an "ABC website" page, like the real embed.
 *
 *   ABC site page:  http://localhost:4101/book                 (iframe -> 127.0.0.1:4102)
 *   Widget:         http://127.0.0.1:4102/booking[?variant=plain]
 *   Submissions:    http://127.0.0.1:4102/api/submissions
 */
import http from 'node:http';

export function startMockAri({ sitePort = 4101, widgetPort = 4102 } = {}) {
  const submissions = [];
  const fullDates = []; // YYYY-MM-DD days where every time slot is taken (tests push to it)

  const widgetHtml = (variant) => `<!doctype html><html><head><meta charset="utf-8"><title>Book</title>
<style>body{font-family:sans-serif;padding:16px} .svc,.day,.slot{margin:4px;padding:8px;border:1px solid #ccc;cursor:pointer;display:inline-block}
.day[disabled],.slot[disabled]{opacity:.35} .hidden{display:none} label{display:block;margin-top:8px}</style></head><body>
<div id="s0"><h2>How would you like to book?</h2>
  <button id="sbs">Step-by-Step (Recommended)</button> <button>AI Assistant</button></div>
<div id="s1" class="hidden"><h2>Choose a service</h2>
  ${['Oil Change', 'Tire Change', 'Brake Inspection', 'Diagnostics', 'Body Work Estimate', 'Other']
    .map((s) => `<div class="svc" role="button" tabindex="0" data-s="${s}"><h3>${s}</h3><p>45 min · from $79</p></div>`).join('')}
</div>
<div id="s2" class="hidden"><h2>Pick a date and time</h2>
  <button id="prev" aria-label="Previous month">‹</button><span id="month"></span><button id="next" aria-label="Next month">›</button>
  <div id="days"></div><div id="slots"></div><button id="toDetails" disabled>Next</button></div>
<div id="s3" class="hidden"><h2>Your details</h2>
  <label for="n">Name *</label><input id="n">
  <label for="p">Phone *</label><input id="p" type="tel">
  <label for="e">Email</label><input id="e" type="email">
  <label for="y">Year</label><input id="y">
  <label for="mk">Make *</label><input id="mk">
  <label for="md">Model</label><input id="md">
  <label for="c">Describe the problem</label><textarea id="c"></textarea>
  <button id="book">Book Appointment</button></div>
<div id="done" class="hidden"><h2>Thank you! Your booking request has been received.</h2></div>
<script>
const VARIANT=${JSON.stringify(variant)}; const FULL=${JSON.stringify(fullDates)}; const M=['January','February','March','April','May','June','July','August','September','October','November','December'];
const D=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const st={}; let view=new Date(); view.setDate(1);
const show=id=>{for(const s of ['s0','s1','s2','s3','done'])document.getElementById(s).classList.toggle('hidden',s!==id)};
sbs.onclick=()=>show('s1');
document.querySelectorAll('.svc').forEach(el=>el.onclick=()=>{st.service=el.dataset.s;setTimeout(()=>{show('s2');cal()},200)});
const pad=n=>String(n).padStart(2,'0');
function cal(){month.textContent=M[view.getMonth()]+' '+view.getFullYear();days.innerHTML='';
 const today=new Date();today.setHours(0,0,0,0);
 const n=new Date(view.getFullYear(),view.getMonth()+1,0).getDate();
 for(let d=1;d<=n;d++){const dt=new Date(view.getFullYear(),view.getMonth(),d);const b=document.createElement('button');b.className='day';b.textContent=d;
  const iso=dt.getFullYear()+'-'+pad(dt.getMonth()+1)+'-'+pad(d);
  if(VARIANT!=='plain'){b.setAttribute('aria-label',D[dt.getDay()]+', '+M[dt.getMonth()]+' '+d+', '+dt.getFullYear());}
  if(dt<today||dt.getDay()===0||dt.getDay()===6)b.disabled=true;
  b.onclick=()=>{st.date=iso;setTimeout(slots,300)};days.appendChild(b);}}
next.onclick=()=>{view.setMonth(view.getMonth()+1);cal()}; prev.onclick=()=>{view.setMonth(view.getMonth()-1);cal()};
function slots(){slotsEl().innerHTML='';for(let m=8*60;m<17*60;m+=30){const h=Math.floor(m/60),mm=m%60;
  const t=((h%12)||12)+':'+pad(mm)+' '+(h<12?'AM':'PM');const b=document.createElement('button');b.className='slot';b.textContent=t;
  if(t==='10:00 AM'||FULL.includes(st.date))b.disabled=true; b.onclick=()=>{st.time=t;toDetails.disabled=false};slotsEl().appendChild(b);}}
const slotsEl=()=>document.getElementById('slots');
toDetails.onclick=()=>show('s3');
p.addEventListener('input',()=>{const d=p.value.replace(/\\D/g,'').slice(0,10);p.value=d.length>6?'('+d.slice(0,3)+') '+d.slice(3,6)+'-'+d.slice(6):d});
book.onclick=async()=>{if(!n.value||!p.value||!mk.value){alert('missing');return}
 await fetch('/api/submit',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...st,name:n.value,phone:p.value,email:e.value,year:y.value,make:mk.value,model:md.value,notes:c.value})});
 show('done')};
</script></body></html>`;

  const widget = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/booking') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(widgetHtml(url.searchParams.get('variant') || 'aria'));
    }
    if (url.pathname === '/api/submit' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        submissions.push(JSON.parse(body));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
      return;
    }
    if (url.pathname === '/api/submissions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(submissions));
    }
    res.writeHead(404).end();
  });

  const site = http.createServer((req, res) => {
    const variant = new URL(req.url, 'http://x').searchParams.get('variant') || 'aria';
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body><h1>ABC Auto · Book online</h1>
<iframe id="ari-booking" src="http://127.0.0.1:${widgetPort}/booking?variant=${variant}" style="width:100%;height:900px;border:0"></iframe></body></html>`);
  });

  return Promise.all([
    new Promise((r) => widget.listen(widgetPort, r)),
    new Promise((r) => site.listen(sitePort, r)),
  ]).then(() => ({
    submissions,
    fullDates,
    close: () => Promise.all([new Promise((r) => widget.close(r)), new Promise((r) => site.close(r))]),
  }));
}
