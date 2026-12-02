import {
  getSessionMessages,
  listSessions,
} from "@anthropic-ai/claude-agent-sdk";

if (process.argv[2]) {
  const messages = await getSessionMessages(process.argv[2], { limit: 12 });
  const preview = messages.flatMap(({ type, message }) => {
    const content = message?.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .filter((p) => p.type === "text")
              .map((p) => p.text)
              .join("\n")
          : "";
    return text ? [{ role: type, text: text.slice(0, 900) }] : [];
  });
  console.log(JSON.stringify(preview));
} else {
  const rows = await listSessions({
    limit: 200,
    includeWorktrees: false,
    includeProgrammatic: false,
  });
  console.log(
    JSON.stringify(
      rows.map((s) => ({
        id: s.sessionId,
        title: (s.customTitle || s.summary || s.sessionId).slice(0, 120),
        cwd: s.cwd,
        time: s.lastModified,
      })),
    ),
  );
}
