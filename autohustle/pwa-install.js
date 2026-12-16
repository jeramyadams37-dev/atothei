(()=>{if("serviceWorker" in navigator)navigator.serviceWorker.register("./sw.js").catch(()=>{});
const standalone=matchMedia("(display-mode: standalone)").matches||navigator.standalone;
if(standalone||localStorage.getItem("pwa-install-dismissed"))return;
const ios=/iphone|ipad|ipod/i.test(navigator.userAgent);
let deferred=null;addEventListener("beforeinstallprompt",e=>{e.preventDefault();deferred=e;show()});
function show(){if(document.getElementById("pwa-banner"))return;
const d=document.createElement("div");d.id="pwa-banner";
d.style.cssText="position:fixed;left:12px;right:12px;bottom:12px;z-index:99999;background:#1c1714;color:#fff;border:1px solid #f59e0b;border-radius:16px;padding:14px 16px;font:15px system-ui;box-shadow:0 8px 30px rgba(0,0,0,.5)";
d.innerHTML="<b>Install AutoHustle on your home screen</b><div style='margin:6px 0 10px;opacity:.9'>"+(ios?"Tap the Share button, then <b>Add to Home Screen</b>.":"Tap Install for the full-screen app.")+"</div>";
const b=document.createElement("button");b.textContent=ios?"Got it":"Install";
b.style.cssText="background:#f59e0b;border:0;border-radius:10px;padding:10px 18px;font-weight:700;font-size:15px";
b.onclick=async()=>{if(deferred){deferred.prompt();await deferred.userChoice}d.remove()};
const x=document.createElement("button");x.textContent="Not now";
x.style.cssText="background:none;border:0;color:#ccc;padding:10px;font-size:15px";
x.onclick=()=>{localStorage.setItem("pwa-install-dismissed","1");d.remove()};
d.append(b,x);document.body.append(d)}
if(ios)setTimeout(show,1500)})();
