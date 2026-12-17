// Check production HTML and all directly referenced Next.js scripts/styles.
const base = process.argv[2] || 'http://127.0.0.1:3000/';
async function run() {
  const page = await fetch(base, { signal: AbortSignal.timeout(10000), cache: 'no-store' });
  if (!page.ok) throw Error('HTML: HTTP ' + page.status);
  const html = await page.text();
  const urls = [...new Set([...html.matchAll(/(?:src|href)=["']([^"']+)["']/gi)].map(m=>new URL(m[1], base)).filter(u=>u.origin===new URL(base).origin&&u.pathname.startsWith('/_next/static/')&&/\.(js|css)$/.test(u.pathname)).map(u=>u.href))];
  if (!urls.some(u=>new URL(u).pathname.endsWith('.js')) || !urls.some(u=>new URL(u).pathname.endsWith('.css'))) throw Error('Next.js JavaScript of CSS ontbreekt in HTML');
  await Promise.all(urls.map(async url=>{
    const response=await fetch(url,{signal:AbortSignal.timeout(10000),cache:'no-store'});
    const type=response.headers.get('content-type')||'';
    const valid=new URL(url).pathname.endsWith('.js')?/javascript|ecmascript/i.test(type):/text\/css/i.test(type);
    if(!response.ok||!valid||!(await response.arrayBuffer()).byteLength) throw Error(url+' HTTP '+response.status+' '+type);
  }));
  console.log('POS HTML, JS en CSS gecontroleerd: '+urls.length+' bestanden OK');
}
run().catch(error=>{console.error(error.message);process.exitCode=1;});
