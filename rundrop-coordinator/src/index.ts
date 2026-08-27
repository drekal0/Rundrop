import { createApp } from "./server";
import { InMemoryStore } from "./store";

const port = Number(process.env.PORT ?? 8787);
const app = createApp(new InMemoryStore());

app.listen(port, () => {
  console.log(`rundrop-coordinator listening on :${port}`);
});
