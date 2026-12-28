process.env.RECEIVER_CODE_KEY = require("node:crypto")
  .randomBytes(32)
  .toString("hex");
// Child process for testnet-flow only. Replace outbound email, never Stellar.
if (!process.send || process.env.E2E_TESTNET !== "yes")
  throw Error("Test runner only");
const realFetch = global.fetch;
global.fetch = async (url, init) => {
  if (String(url) !== "https://api.resend.com/emails")
    return realFetch(url, init);
  const mail = JSON.parse(init.body);
  if (mail.to[0] !== "receiver@example.invalid")
    return new Response("", { status: 403 });
  const code = /Receiver code: ([a-f0-9]{32})/.exec(mail.text)?.[1];
  if (code) process.send({ code });
  return Response.json({ id: "test-inbox" });
};
const { Server } = require("node:http");
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  this.once("listening", () => process.send({ ready: true }));
  return listen.apply(this, args);
};
require("./dist/index");
