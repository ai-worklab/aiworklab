import { createEffect } from "solid-js"
import { useTheme } from "../context/theme"
import { DIALOG_LIST_INSET, useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { DialogIntegration } from "./dialog-integration"
import { useConnected } from "./use-connected"

// aiworklab: the first screen a new user sees when nothing is connected. People sign in with an account they already
// have, or a key, and their prompts go straight to that provider.
export function DialogSignIn(props: { onConnected: (integrationID?: string) => void }) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const connected = useConnected()
  // Integrations finish loading after startup; a connection that shows up late (an API key in the environment) closes
  // the dialog it should never have needed.
  createEffect(() => {
    if (connected()) dialog.clear()
  })
  const connect = (integrationID?: string) =>
    dialog.replace(() => (
      <DialogIntegration
        integrationID={integrationID}
        autoConnect={integrationID !== undefined}
        onConnected={props.onConnected}
      />
    ))

  return (
    <DialogSelect
      title="Welcome to aiworklab · sign in to start"
      flat={true}
      options={[
        {
          title: "Sign in with ChatGPT",
          value: "openai",
          description: "Use your ChatGPT plan",
          onSelect: () => connect("openai"),
        },
        {
          title: "Sign in with Claude",
          value: "claude-agent",
          description: "Use your Claude plan through Claude Code on this computer",
          onSelect: () => connect("claude-agent"),
        },
        {
          title: "Sign in with GitHub Copilot",
          value: "github-copilot",
          description: "Use your Copilot plan",
          onSelect: () => connect("github-copilot"),
        },
        {
          title: "Use an API key",
          value: "key",
          description: "Anthropic, OpenAI, Google, OpenRouter and more",
          onSelect: () => connect(),
        },
        {
          title: "Not now",
          value: "later",
          description: "Sign in later with /connect",
          onSelect: () => dialog.clear(),
        },
      ]}
      footer={
        <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
          <text fg={theme.text.muted}>Your prompts go straight to your provider. aiworklab never resells tokens.</text>
        </box>
      }
    />
  )
}
