import { OTPInput } from "input-otp";
import { normalizeShortCode, pastedChatToken } from "./chat-link";

type Props = {
  id: string;
  busy: boolean;
  code: string;
  onChange(code: string): void;
  onChatToken?(token: string): void;
};

export function ShortCode({ id, busy, code, onChange, onChatToken }: Props) {
  const numeric = !!onChatToken;
  return (
      <OTPInput id={id} maxLength={8} autoFocus={numeric} inputMode={numeric ? "numeric" : "text"}
        autoCapitalize={numeric ? "none" : "characters"} autoComplete="off" disabled={busy} value={code}
        pattern={numeric ? "^[0-9]*$" : "^[2-9A-HJ-NP-Za-hj-np-z]*$"}
        pasteTransformer={normalizeShortCode}
        onPasteCapture={event => {
          if (!onChatToken) return;
          const text = event.clipboardData.getData("text");
          const token = pastedChatToken(text, location.origin);
          if (!token && /^[0-9]{1,7}$/.test(text)) return;
          event.preventDefault();
          event.stopPropagation();
          if (token) onChatToken(token);
        }}
        onChange={value => {
          if (onChatToken && value.length === 8) onChatToken(value);
          else onChange(normalizeShortCode(value));
        }}
        render={({ slots }) => <div aria-hidden="true" className="grid w-full max-w-xs grid-cols-8 gap-1.5">
          {slots.map(({ char, isActive }, index) => <span key={index} className={`grid h-11 min-w-0 place-items-center rounded-md border font-mono text-base font-semibold ${index === 4 ? "ml-1" : ""} ${isActive ? "border-brand ring-1 ring-brand" : "border-line bg-neutral-50"}`}>{char ?? "·"}</span>)}
        </div>}
      />
  );
}
