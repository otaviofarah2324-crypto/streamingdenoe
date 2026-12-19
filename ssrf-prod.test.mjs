const W = "http://127.0.0.1:8788";
let pass = 0, fail = 0;
const hosts = ["http://127.0.0.1/", "http://localhost/", "http://10.1.2.3/", "http://192.168.0.10/", "http://172.16.5.5/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "http://2130706433/", "http://0x7f000001/", "http://intranet/", "http://foo.internal/", "http://user:pw@example.com/", "ftp://example.com/", "http://0.0.0.0/", "http://100.64.0.1/"];
for (const h of hosts) {
  for (const mode of ["api", "portal", "probe"]) {
    let r;
    if (mode === "api") r = await fetch(`${W}/?url=${encodeURIComponent(h)}`);
    else if (mode === "probe") r = await fetch(`${W}/?probe=${encodeURIComponent(h)}`);
    else { const m = h.match(/^(https?):\/\/([^\/]+)/); if (!m) continue; r = await fetch(`${W}/p/${m[1]}/${m[2]}/`); }
    const ok = r.status === 403 || r.status === 400;
    ok ? pass++ : fail++;
    if (!ok) console.log("  FAIL", mode, h, r.status);
  }
}
console.log(`ssrf prod: ${pass} bloqueados, ${fail} falhas`);
process.exit(fail ? 1 : 0);
