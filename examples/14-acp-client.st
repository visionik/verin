/// Example consumer using `use acp/client` to build a custom ACP prompt workflow.
use acp/client

input workDir: str = "."
input question: str = "Explain StateScript in one sentence."

initMsg = client.initRequest(1, "statescript-demo")
sessMsg = client.newSessionRequest(2, workDir)
promptMsg = client.promptRequest(3, "sess-1", question)

return {
  init: json.decode(initMsg),
  session: json.decode(sessMsg),
  prompt: json.decode(promptMsg),
}
