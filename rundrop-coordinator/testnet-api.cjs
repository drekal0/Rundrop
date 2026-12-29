// Child process for manual testnet acceptance only.
if (!process.send || process.env.E2E_TESTNET !== "yes")
  throw Error("Test runner only");
const { Server } = require("node:http");
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  this.once("listening", () => process.send({ ready: true }));
  return listen.apply(this, args);
};
require("./dist/index");
