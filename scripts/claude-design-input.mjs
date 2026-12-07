import { readFile } from "node:fs/promises";

const [prompt, image] = await Promise.all([
  readFile(process.argv[2], "utf8"),
  readFile(process.argv[3], "base64"),
]);

process.stdout.write(JSON.stringify({
  type: "user",
  parent_tool_use_id: null,
  message: {
    role: "user",
    content: [
      { type: "text", text: prompt },
      { type: "image", source: { type: "base64", media_type: "image/png", data: image } },
    ],
  },
}) + "\n");
