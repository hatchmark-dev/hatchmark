import { serveStatic } from "./static-server.ts";

const [root = "."] = process.argv.slice(2);
const server = await serveStatic(root);
console.log(server.url);
