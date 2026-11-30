import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const archiveName = /^tool-output\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.txt$/;
const offloadName = /^\d{1,12}\/media_[A-Za-z0-9_-]{1,128}\.(png|jpe?g|gif|webp)$/;
const conversationIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
export const isNativeConversationId = id => conversationIdPattern.test(id);

function matchesImage(head, kind) {
  if (kind === "png") return head.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
  if (kind === "jpg" || kind === "jpeg") return head.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
  if (kind === "gif") return ["GIF87a", "GIF89a"].includes(head.toString("ascii", 0, 6));
  return head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP";
}

/** Shared by PreToolUse and ACP's permission handler. Only canonical, session-owned files qualify. */
export function allowsNativeRead(name, args, sessionId, { archiveDirectory, brainDirectory }) {
  const file = name === "read_file" ? args?.Path : name === "view_file" ? args?.AbsolutePath : undefined;
  if (typeof file !== "string" || !isAbsolute(file) || resolve(file) !== file) return false;
  const archive = archiveName.test(relative(archiveDirectory, file));
  const steps = join(brainDirectory, sessionId, ".system_generated", "steps");
  const kind = offloadName.exec(relative(steps, file))?.[1];
  if (!archive && !kind) return false;

  try {
    if (realpathSync(file) !== file) return false;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()) return false;
      if (archive) return true;
      if (stat.size < 1 || stat.size > 20 * 1024 * 1024) return false;
      const head = Buffer.alloc(12);
      return matchesImage(head.subarray(0, readSync(fd, head)), kind);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false; // An inaccessible or changed path is not an authorization.
  }
}

function permitsTool(input, policy) {
  if (policy.toolFree || input.conversationId !== policy.sessionId) return false;
  const { name, args } = input.toolCall;
  const { serverName, aliases } = policy;
  if (name === "call_mcp_tool" || name === "mcp_tool") {
    return (args?.ServerName ?? args?.serverName) === serverName && aliases.includes(args?.ToolName ?? args?.toolName);
  }
  const prefix = `mcp_${serverName}_`;
  if (name.startsWith(prefix)) return aliases.includes(name.slice(prefix.length));
  return allowsNativeRead(name, args, policy.sessionId, policy);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const deny = { decision: "deny", reason: "Use the active Pi MCP bridge. Native reads are limited to this session's archives and offloaded images." };
  let result;
  try {
    const policy = JSON.parse(readFileSync(process.argv[2], "utf8"));
    const input = JSON.parse(readFileSync(0, "utf8"));
    result = permitsTool(input, policy) ? { decision: "allow" } : deny;
  } catch {
    result = deny;
  }
  console.log(JSON.stringify(result));
}
