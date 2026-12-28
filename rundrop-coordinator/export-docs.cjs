// Run after npm run build. This export does not load .env or access a database.
const fs = require("node:fs");
const path = require("node:path");
const out = process.argv[2] || "dist/reference";
fs.mkdirSync(out, { recursive: true });
const spec = JSON.stringify(require("./dist/openapi").spec, null, 2);
const asset = (name) =>
  fs.readFileSync(require.resolve("swagger-ui-dist/" + name), "utf8");
const script = (s) => s.replace(/<\/script/gi, "<\\/script");
fs.writeFileSync(path.join(out, "openapi.json"), spec);
fs.writeFileSync(
  path.join(out, "Rundrop-Swagger.html"),
  `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Rundrop | API reference</title><style>${asset("swagger-ui.css")}
body{margin:0}header{background:#102942;color:white;font:16px system-ui;padding:20px 4%}header b{color:#7fe6ce;margin-right:24px}header button{background:white;color:#102942;border:none;border-radius:6px;padding:9px 14px;cursor:pointer;margin:4px 18px}.swagger-ui .auth-wrapper{display:none}</style></head>
<body><header><b>RUNDROP</b>Testnet API · Read-only reference<button id="download">Download OpenAPI JSON</button></header>
<div id="swagger-ui"></div><script>${script(asset("swagger-ui-bundle.js"))}
</script><script>
const definition=${script(spec)};
document.querySelector("#download").onclick=()=>{const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([JSON.stringify(definition,null,2)],{type:"application/json"}));a.download="openapi.json";a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000)};
SwaggerUIBundle({spec:definition,dom_id:"#swagger-ui",validatorUrl:null,supportedSubmitMethods:[],filter:true,defaultModelsExpandDepth:1,displayRequestDuration:false});
</script></body></html>`,
);
