import { Plugin } from "@opencode/plugin/tui"
import { createMemo, Show } from "solid-js"

const appList = new Intl.ListFormat("en")

export default Plugin.define({
  id: "supervised-computer-use.tui",
  setup(context) {
    const { session } = context.data
    return context.ui.slot({
      append: "session.composer.top",
      render(input) {
        const message = createMemo(() => {
          const { sessionID } = input
          // Match the terminal's order: the current session, then any child sessions in this view.
          const sessions = session.get(sessionID)?.parentID
            ? [sessionID]
            : [sessionID, ...session.family(sessionID).filter((id) => id !== sessionID)]
          const request = sessions.flatMap((id) => session.permission.list(id) ?? [])[0]
          if (request?.action !== "computer_use") return
          return `Allow OpenCode to control ${appList.format(request.resources)} for this session?`
        })

        // OpenCode 2.4's built-in panel omits the message for custom permission actions.
        return (
          <Show when={message()}>
            <text fg={context.theme.text.base} marginLeft={2} wrapMode="word">
              {message()}
            </text>
          </Show>
        )
      },
    })
  },
})
