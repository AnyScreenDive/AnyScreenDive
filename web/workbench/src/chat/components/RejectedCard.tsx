import { AlertTriangle, PencilLine } from "lucide-react";
import { useChatLang } from "../lib/chatI18n";
import type { SwiftChatMessage } from "../types";
import { RichEditorialText } from "./RichEditorialText";

export function RejectedCard({ message, onEditInComposer }: { message: SwiftChatMessage; onEditInComposer: (text: string) => void }) {
  const { pick } = useChatLang();
  const issues = message.checkIssues ?? [];
  return (
    <div className="reject-card bg-(--warn-bg) border border-(--warn-border) rounded-[13px] px-4 py-[15px] flex flex-col gap-[11px] shadow-(--shadow-card)">
      <div className="flex items-center gap-2">
        <AlertTriangle className="text-chat-orange shrink-0" size={15} strokeWidth={1.9} aria-hidden="true" />
        <span className="text-[14.5px] font-semibold tracking-[-0.015em]">{message.checkTitle || pick("Prompt check failed", "用例检查未通过")}</span>
      </div>
      {issues.length > 0 && <RichEditorialText text={issues.map((i) => `• ${i}`).join("\n")} size="md" emphasizePlaceholders />}
      {message.checkSuggestion && <RichEditorialText text={message.checkSuggestion} size="sm" muted />}
      {message.originalPrompt && (
        <div className="flex">
          <button type="button" className="pill-btn" onClick={() => onEditInComposer(message.originalPrompt!)}>
            <PencilLine size={13} strokeWidth={1.6} aria-hidden="true" />{pick("Edit in composer", "填入输入框修改")}
          </button>
        </div>
      )}
    </div>
  );
}
