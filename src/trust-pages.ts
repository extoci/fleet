import { BRAND_WORDMARK_SVG, escape, page } from "./pages.ts";

export type TrustDevice = "mac" | "windows" | "ios" | "other";

/** iPads identify as Macs, so the page corrects that case in the browser. */
export function trustDevice(userAgent = "", override: string | null = null): TrustDevice {
  if (override === "mac" || override === "windows" || override === "ios" || override === "other") {
    return override;
  }
  if (/iphone|ipad|ipod/i.test(userAgent)) return "ios";
  if (/macintosh|mac os x/i.test(userAgent)) return "mac";
  if (/windows/i.test(userAgent)) return "windows";
  return "other";
}

// A name nobody opens directly, so a click-through exception can't fake trust.
// Resolves true (trusted), false (rejected), or null (no answer in time).
export const trustProbe = (
  url: string,
): string => `const fleetTrusted=()=>{const c=new AbortController();let late=false;const t=setTimeout(()=>{late=true;c.abort()},4000);
return fetch(${JSON.stringify(url)}+'?'+Date.now(),{mode:'no-cors',cache:'no-store',credentials:'omit',signal:c.signal}).then(()=>true,()=>late||!navigator.onLine?null:false).finally(()=>clearTimeout(t))};
const fleetLater=()=>{try{return localStorage.getItem('fleet-trust-later')==='1'}catch{return false}};`;

export const loginTrustScript = (url: string): string =>
  `(()=>{${trustProbe(url)}const f=document.getElementById('trust-needed');if(!f.value&&!fleetLater())fleetTrusted().then(ok=>{if(ok===false)f.value='1'});f.form.addEventListener('submit',()=>{if(f.value)try{localStorage.setItem('fleet-trust-later','1')}catch{}})})();`;

export const homeTrustScript = (url: string): string =>
  `(()=>{${trustProbe(url)}const line=document.getElementById('trust-line');if(/Macintosh/.test(navigator.userAgent)&&navigator.maxTouchPoints>1)line.querySelector('span').textContent='iPad';fleetTrusted().then(ok=>{if(ok===false)line.hidden=false})})();`;

interface Guide {
  noun: string;
  download: string;
  file: string;
  downloadHint: string;
  title: string;
  steps: string[];
  picture: string;
  undo: string;
}

const row = (label: string, value: string, active = false): string =>
  `<div class="pic-row${active ? " pic-active" : ""}"><span>${label}</span><span>${value}</span></div>`;
const picture = (title: string, rows: string): string =>
  `<div class="pic" aria-hidden="true"><div class="pic-title">${title}</div>${rows}</div>`;
const SWITCH = '<i class="pic-switch"></i>';

const GUIDES: Record<TrustDevice, Guide> = {
  mac: {
    noun: "Mac",
    download: "Download certificate",
    file: "/trust/fleet.cer",
    downloadHint: "You'll open it in the next step.",
    title: "Now, tell your Mac to trust it.",
    steps: [
      "Open <b>fleet.cer</b> from your Downloads.",
      "Change <b>Keychain</b> to <b>login</b>, then click <b>Add</b>.",
      "Click <b>login</b> on the left, search for <b>Fleet</b>, and double-click <b>Fleet private apps</b>.",
      "Click the small arrow next to <b>Trust</b>, then set <b>When using this certificate</b> to <b>Always Trust</b>.",
      "Close the window and approve with Touch ID or your password.",
    ],
    picture:
      picture("Step 2: Add Certificates", row("Keychain", "login ⌄", true)) +
      picture(
        "Step 4: Fleet private apps",
        `${row("▾ Trust", "Click the arrow to open")}${row("When using this certificate", "Always Trust ⌄", true)}`,
      ),
    undo: "delete Fleet private apps in Keychain Access",
  },
  windows: {
    noun: "PC",
    download: "Download certificate",
    file: "/trust/fleet.cer",
    downloadHint: "You'll open it in the next step.",
    title: "Now, tell your PC to trust it.",
    steps: [
      "Open <b>fleet.cer</b> from your Downloads.",
      "Click <b>Install Certificate</b>, then choose <b>Current User</b>.",
      "Choose <b>Place all certificates in the following store</b>, then <b>Browse</b>.",
      "Pick <b>Trusted Root Certification Authorities</b> and finish. Choose <b>Yes</b> when Windows asks.",
    ],
    picture: picture(
      "Certificate store",
      `${row("Personal", "")}${row("Trusted Root Certification Authorities", "✓", true)}`,
    ),
    undo: "delete Fleet private apps in Manage user certificates",
  },
  ios: {
    noun: "device",
    download: "Download profile",
    file: "/trust/fleet.mobileconfig",
    downloadHint: "Tap Allow when Safari asks.",
    title: "Now, tell your device to trust it.",
    steps: [
      "In <b>Settings › General › VPN &amp; Device Management</b>, install <b>Fleet private apps</b>.",
      "In <b>Settings › General › About › Certificate Trust Settings</b>, turn on <b>Fleet private apps</b>.",
    ],
    picture: picture("Certificate Trust Settings", row("Fleet private apps", SWITCH, true)),
    undo: "remove the Fleet private apps profile in Settings",
  },
  other: {
    noun: "device",
    download: "Download certificate",
    file: "/trust/fleet.cer",
    downloadHint: "Your browser or device settings will ask for this file next.",
    title: "Now, tell your device to trust it.",
    steps: [
      "Open the certificate settings in your browser or device.",
      "Import the file as a trusted <b>certificate authority</b>.",
      "If you're asked what to trust it for, choose <b>websites</b>.",
    ],
    picture: picture("Trusted authorities", row("Fleet private apps", "✓", true)),
    undo: "remove Fleet private apps from the same settings",
  },
};

const TRUST_CSS = `<style>
.wiz-step p{max-width:54ch}
.trust-steps{margin:0;padding:0;list-style:none;counter-reset:s;width:100%}
.trust-steps li{counter-increment:s;display:grid;grid-template-columns:28px 1fr;gap:12px;padding:9px 0;color:var(--muted)}
.trust-steps li::before{content:counter(s);display:grid;place-items:center;width:28px;height:28px;border:1px solid var(--border-strong);border-radius:50%;font-family:var(--font-mono);font-size:14px;color:var(--fg)}
.trust-steps b{font-weight:500;color:var(--fg)}
.pic{width:100%;margin-top:20px;border:1px solid var(--border-strong);border-radius:10px;background:var(--input);overflow:hidden}
.pic-title{padding:10px 16px;border-bottom:1px solid var(--border);text-align:center;font-size:14px;color:var(--muted)}
.pic-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 16px;color:var(--muted)}
.pic-active{margin:6px;padding:9px 10px;border-radius:6px;outline:2px solid var(--violet);color:var(--fg)}
.pic-switch{display:block;width:42px;height:25px;border-radius:99px;background:var(--ok);position:relative}
.pic-switch::after{content:"";position:absolute;right:2px;top:2px;width:21px;height:21px;border-radius:50%;background:#fff}
.trust-about{margin-top:24px;padding-top:16px;border-top:1px solid var(--border);width:100%;color:var(--muted)}
.trust-about summary{cursor:pointer;color:var(--fg);width:fit-content;border-radius:4px}
.trust-about summary:focus-visible{outline:2px solid var(--violet);outline-offset:4px}
.trust-about p{margin-top:12px}
.trust-status{margin-top:18px}
</style>`;

const trustScript = (url: string): string => `(()=>{${trustProbe(url)}
const q=new URL(location.href);
if(/Macintosh/.test(navigator.userAgent)&&navigator.maxTouchPoints>1&&!q.searchParams.has('device')){q.searchParams.set('device','ios');location.replace(q);return}
const panes=[...document.querySelectorAll('[data-pane]')],bars=[...document.querySelectorAll('.wiz-bar')],status=document.getElementById('trust-status');
let step=1,busy=false;
const show=n=>{step=n;panes.forEach((el,i)=>{el.hidden=i+1!==n});bars.forEach((b,i)=>{b.dataset.state=i+1===n?'active':i+1<n?'done':'todo'});
try{sessionStorage.setItem('fleet-trust-step',n)}catch{}panes[n-1].querySelector('h1').focus({preventScroll:true})};
const check=async manual=>{if(busy)return;busy=true;const ok=await fleetTrusted();busy=false;
if(ok){try{localStorage.removeItem('fleet-trust-later')}catch{}if(step!==3)show(3)}
else if(manual)status.textContent=ok===null?"Fleet didn't answer. Check that Tailscale is connected.":"Not yet. If you've finished these steps, quit your browser completely and open Gate again."};
document.addEventListener('click',e=>{const t=e.target.closest('[data-go],[data-check]');if(!t)return;
if(t.dataset.go)show(Number(t.dataset.go));else check(true)});
let saved=1;try{saved=Number(sessionStorage.getItem('fleet-trust-step'))}catch{}
show(saved===2?2:1);
check(false);setInterval(()=>{if(step===2&&!document.hidden)check(false)},2500);
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&step<3)check(false)});
})();`;

export const trustPage = (params: {
  device: TrustDevice;
  continueUrl: string;
  probeUrl: string;
  limited: boolean;
}): string => {
  const guide = GUIDES[params.device];
  const next = escape(params.continueUrl);
  const reach = params.limited
    ? "It only works for addresses ending in .fleet, so it changes nothing about other websites."
    : "This Fleet's certificate isn't limited to .fleet addresses. If someone stole its private key, they could imitate other websites to you, so keep the computer running Fleet secure. Running fleet setup --new-certificate there fixes this.";
  return page(
    "Trust my Fleet",
    `${TRUST_CSS}<div class="wiz-bars" aria-hidden="true"><span class="wiz-bar"></span><span class="wiz-bar"></span><span class="wiz-bar"></span></div>
<section class="wiz-step" data-pane="1"><h1 tabindex="-1">First, download your Fleet's certificate.</h1><p>${guide.downloadHint}</p><div class="actions"><a class="button" href="${guide.file}" data-go="2" download>${guide.download}</a><button class="text-btn" type="button" data-go="2">Next &rarr;</button><a class="text-link" href="${next}">Not now</a></div><details class="trust-about" open><summary>What does this do?</summary><p>Think of it as an ID check. Every Fleet app shows your browser an ID, but your ${guide.noun} doesn't know who issued it, so you get a warning. This certificate tells your ${guide.noun} that the ID comes from your Fleet.</p><p>It doesn't let Fleet see your files, passwords, or browsing. ${reach}</p><p>Only do this for a Fleet that you or someone you trust set up. You can undo it anytime: ${guide.undo}.</p></details></section>
<section class="wiz-step" data-pane="2" hidden><h1 tabindex="-1">${guide.title}</h1><ol class="trust-steps">${guide.steps.map((step) => `<li><span>${step}</span></li>`).join("")}</ol>${guide.picture}<p class="trust-status" id="trust-status" role="status">This page will continue when it's done.</p><div class="actions"><button type="button" data-check>I've done this</button><button class="text-btn" type="button" data-go="1">&larr; Back</button></div></section>
<section class="wiz-step" data-pane="3" hidden><h1 tabindex="-1">All set.</h1><p>Your ${guide.noun} trusts your Fleet. No more warning screens.</p><p>Still see "Not secure"? Quit your browser completely and open it again.</p><div class="actions"><a class="button" href="${next}">Continue</a></div></section>`,
    { script: trustScript(params.probeUrl) },
  );
};

const DIALOG_CSS = `:host{all:initial;color-scheme:dark light}
dialog{--bg:#090909;--fg:#f0f0f0;--muted:rgba(255,255,255,.64);--line:rgba(255,255,255,.2);--violet:#a873fa;box-sizing:border-box;width:min(520px,calc(100% - 32px));max-height:calc(100dvh - 32px);margin:auto;padding:32px;overflow-y:auto;border:1px solid var(--line);border-radius:16px;background:var(--bg);color:var(--fg);font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,system-ui,sans-serif;box-shadow:0 24px 80px rgba(0,0,0,.4)}
dialog::backdrop{background:rgba(255,255,255,.1);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}
header{margin:0 0 24px}
svg{display:block;width:auto;height:32px}
h2{margin:0 0 16px;font-family:"Fleet Pixel Square",sans-serif;font-size:clamp(26px,5vw,34px);font-weight:400;line-height:1.15;letter-spacing:-.02em}
p{margin:0 0 12px;color:var(--muted)}
div{display:flex;flex-wrap:wrap;align-items:center;gap:20px;margin-top:24px}
a,button{display:inline-flex;align-items:center;height:44px;border-radius:8px;font:inherit;cursor:pointer}
a{padding:0 20px;background:var(--fg);color:var(--bg);font-weight:500;text-decoration:none}
button{padding:0 4px;border:0;background:none;color:var(--muted)}
a:hover{opacity:.88}button:hover{color:var(--fg)}
a:focus-visible,button:focus-visible{outline:2px solid var(--violet);outline-offset:3px}
@media(prefers-color-scheme:light){dialog{--bg:#fafafa;--fg:#0a0a0a;--muted:rgba(10,10,10,.64);--line:rgba(10,10,10,.2);--violet:#6d3fd1}dialog::backdrop{background:rgba(0,0,0,.16)}}
@media(max-width:480px){dialog{padding:24px 20px}}`;

export const trustNoun = (userAgent?: string): string => GUIDES[trustDevice(userAgent)].noun;

/**
 * Shown once over the page a browser lands on after signing in without trust.
 * A shadow root keeps app styles and Fleet styles apart.
 */
export function trustDialog(userAgent: string | undefined, trustUrl: string): string {
  const noun = trustNoun(userAgent);
  const html = `<style>${DIALOG_CSS}</style><dialog role="alertdialog" aria-labelledby="t" aria-describedby="d"><header>${BRAND_WORDMARK_SVG}</header><h2 id="t">Was that warning screen annoying?</h2><p id="d">Sorry about that. Browsers only trust websites that certain companies vouch for. Your Fleet is private, so no company has ever heard of it.</p><p>You can tell your <span>${noun}</span> to trust your Fleet! You only have to do this once, and it'll work for all your Fleet apps.</p><div><a href="${escape(trustUrl)}" target="_blank" rel="noopener">Trust my Fleet</a><button type="button">Not now</button></div></dialog>`;
  return `<script>(()=>{const host=document.createElement('fleet-trust');const root=host.attachShadow({mode:'open'});root.innerHTML=${JSON.stringify(html).replaceAll("<", "\\u003c")};
if(/Macintosh/.test(navigator.userAgent)&&navigator.maxTouchPoints>1)root.querySelector('span').textContent='iPad';
new FontFace('Fleet Pixel Square',"url('/__fleet/assets/geist-pixel-square.woff2')").load().then(f=>document.fonts.add(f)).catch(()=>{});
document.documentElement.append(host);const d=root.querySelector('dialog');d.addEventListener('close',()=>host.remove());
root.querySelector('a').addEventListener('click',()=>setTimeout(()=>d.close()));root.querySelector('button').addEventListener('click',()=>d.close());d.showModal()})();</script>`;
}
