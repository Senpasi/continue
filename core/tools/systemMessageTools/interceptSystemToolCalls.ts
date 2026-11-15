import { ChatMessage, PromptLog, TextMessagePart } from "../..";
import { normalizeToMessageParts } from "../../util/messageContent";
import { detectToolCallStart } from "./detectToolCallStart";
import { createDelta, splitAtCodeblocksAndNewLines } from "./systemToolUtils";
import {
  getInitialToolCallParseState,
  SystemMessageToolsFramework,
  ToolCallParseState,
} from "./types";

// Special marker name. We intentionally do NOT register this as a real tool, so
// callTool() throws "Tool not found" and the message reaches the model as a tool
// error, which both (a) instructs the model and (b) keeps the chain going.
export const INVALID_TOOL_FORMAT_CALL = "__invalid_tool_call_format__";
const INVALID_TOOL_FORMAT_MSG =
  "Format error: you emitted a ```tool code block inside your reasoning/thinking, " +
  "which is ignored and does NOT execute. Either (1) output the ```tool code block " +
  "as a normal assistant message (not inside reasoning) to actually run it, or " +
  "(2) reply in plain text without any ```tool block. Do not re-emit it in reasoning.";

// Returns the first fully-closed ```tool ... ``` block found in a thinking buffer.
function findClosedToolBlock(buffer: string): boolean {
  const opens = buffer.match(/```tool\b/gi);
  if (!opens) return false;
  const closes = buffer.match(/```/g);
  // need an opening fence AND a later closing fence to count as a real (closed) block
  return !!closes && closes.length > opens.length;
}

/*
    Function to intercept tool calls in markdown code blocks format from a chat message stream
    1. Skips non-assistant messages
    2. Intercepts text that looks like a tool call in a markdown code block format:
    ```tool
    TOOL_NAME: example_tool
    BEGIN_ARG: arg1
    value
    END_ARG
    ```
    3. Parses tool calls line by line and generates proper tool call deltas
    4. Once the tool call is complete, resets state for potential future tool calls
*/
export async function* interceptSystemToolCalls(
  messageGenerator: AsyncGenerator<ChatMessage[], PromptLog | undefined>,
  abortController: AbortController,
  systemToolFramework: SystemMessageToolsFramework,
): AsyncGenerator<ChatMessage[], PromptLog | undefined> {
  let buffer = "";
  let parseState: ToolCallParseState | undefined;

  let sawRealToolCall = false;
  let sawToolBlockInThinking = false;
  let thinkingBuffer = "";

  while (true) {
    const result = await messageGenerator.next();
    if (result.done) {
      // Case: non-standard tool termination causes hanging args
      if (parseState && !parseState.done && parseState.processedArgNames.size) {
        yield [
          {
            role: "assistant",
            content: "",
            toolCalls: [createDelta("", "}", parseState.toolCallId)],
          },
        ];
      }

      // No real tool call was produced, but the model leaked one into thinking.
      // Inject a sentinel tool-call so the model receives a format error and the
      // agent chain continues instead of silently stopping.
      if (!sawRealToolCall && sawToolBlockInThinking) {
        yield [
          {
            role: "assistant",
            content: "",
            toolCalls: [
              createDelta(
                INVALID_TOOL_FORMAT_CALL,
                JSON.stringify({ message: INVALID_TOOL_FORMAT_MSG }),
                "call_invalid_format",
              ),
            ],
          },
        ];
      }

      return result.value;
    } else {
      for await (const message of result.value) {
        if (abortController.signal.aborted) {
          break;
        }
        if (message.role === "thinking") {
          thinkingBuffer += normalizeToMessageParts(message)
            .filter((p): p is TextMessagePart => p.type === "text")
            .map((p) => p.text)
            .join("");
          if (!sawToolBlockInThinking && findClosedToolBlock(thinkingBuffer)) {
            sawToolBlockInThinking = true;
          }
          yield [message];
          continue;
        }
        // Non-assistant messages pass through untouched.
        if (message.role !== "assistant") {
          yield [message];
          continue;
        }

        // Native/real tool calls: pass through, but remember them so the
        // thinking-block guard below doesn't fire.
        if (message.toolCalls && message.toolCalls.length > 0) {
          sawRealToolCall = true;
          yield [message];
          continue;
        }

        const parts = normalizeToMessageParts(message);

        // Image output cannot be combined with tools
        if (parts.find((part) => part.type === "imageUrl")) {
          yield [message];
          continue;
        }

        const chunks = (parts as TextMessagePart[])
          .map((part) => splitAtCodeblocksAndNewLines(part.text))
          .flat();

        for (const chunk of chunks) {
          buffer += chunk;
          if (!parseState) {
            const { isInPartialStart, isInToolCall, modifiedBuffer } =
              detectToolCallStart(buffer, systemToolFramework);

            if (isInPartialStart) {
              continue;
            }
            if (isInToolCall) {
              parseState = getInitialToolCallParseState();
              buffer = modifiedBuffer;
            }
          }

          if (parseState && !parseState.done) {
            const delta = systemToolFramework.handleToolCallBuffer(
              buffer,
              parseState,
            );
            if (delta) {
              sawRealToolCall = true;
              yield [
                {
                  ...message,
                  content: "",
                  toolCalls: [delta],
                },
              ];
            }
            // Completed tool calls should not terminate parsing for subsequent
            // chunks/messages; reset state so normal content (or another tool
            // call) can be handled.
            if (parseState.done) {
              parseState = undefined;
            }
          } else {
            // Yield normal assistant message
            yield [
              {
                ...message,
                content: [{ type: "text", text: buffer }],
              },
            ];
          }
          buffer = "";
        }
      }
    }
  }
}
