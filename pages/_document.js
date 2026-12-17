import { Html, Head, Main, NextScript } from 'next/document';

export default function Document() {
  return (
    <Html lang="nl">
      <Head>
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
        <script dangerouslySetInnerHTML={{ __html: "(function(){var failed=[];window.addEventListener('error',function(event){var el=event.target;var url=el&&(el.src||el.href);if(url&&url.indexOf('/_next/static/')!==-1)failed.push(url);},true);setTimeout(function(){if(window.__bdmPosMounted)return;var panel=document.createElement('div');panel.setAttribute('role','alert');panel.style.cssText='position:fixed;inset:auto 12px 12px;padding:20px;max-width:600px;background:#111827;color:white;font:16px Arial,sans-serif;border-radius:8px;z-index:2147483647';var p=document.createElement('p');p.textContent='De POS-app start niet. '+(failed.length?failed.length+' app-bestanden konden niet laden.':'De JavaScript-start is niet bevestigd.');panel.appendChild(p);var a=document.createElement('a');a.href='/api/recover';a.style.color='#fff';a.textContent='Herstel en controleer de POS';panel.appendChild(a);document.body.appendChild(panel);},10000);})();" }} />
      </Head>
      <body className="bg-white text-black antialiased">
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}
