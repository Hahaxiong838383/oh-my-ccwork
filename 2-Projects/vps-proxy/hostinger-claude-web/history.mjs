import {
  deleteSession,
  getSessionInfo,
  getSessionMessages,
  renameSession,
  listSessions,
} from "@anthropic-ai/claude-agent-sdk";

const [action, sid, title] = process.argv.slice(2);
if (action === "rename") {
  await renameSession(sid, title);
  if ((await getSessionInfo(sid))?.customTitle !== title)
    throw new Error("Official title verification failed");
} else if (action === "delete") {
  try {
    await deleteSession(sid);
  } catch (error) {
    if (!error.message.startsWith(`Session ${sid} not found`)) throw error;
    process.exitCode = 3;
  }
  if (await getSessionInfo(sid)) throw new Error("Official session still exists");
} else if (action === "exists") {
  console.log(JSON.stringify(Boolean(await getSessionInfo(sid))));
} else if (action) {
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
