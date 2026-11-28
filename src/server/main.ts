import { createChatServer } from "./server";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 3000);

createChatServer().listen(PORT, HOST, () => {
  console.log(`API running at http://${HOST}:${PORT}`);
});
