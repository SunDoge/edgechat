import { OTPInput } from "input-otp";
import { normalizeShortCode } from "./chat-link";

export function ShortCode({ id, busy, code, onChange }: { id: string; busy: boolean; code: string; onChange(code: string): void }) {
  return (
      <OTPInput id={id} maxLength={8} inputMode="text" autoCapitalize="characters" autoComplete="off"
        disabled={busy} value={code} pattern="^[2-9A-HJ-NP-Za-hj-np-z]*$" pasteTransformer={normalizeShortCode}
        onChange={(value) => { onChange(normalizeShortCode(value)); }}
        render={({ slots }) => <div aria-hidden="true" className="grid w-full max-w-xs grid-cols-8 gap-1.5">
          {slots.map(({ char, isActive }, index) => <span key={index} className={`grid h-11 min-w-0 place-items-center rounded-md border font-mono text-base font-semibold ${index === 4 ? "ml-1" : ""} ${isActive ? "border-brand ring-1 ring-brand" : "border-line bg-neutral-50"}`}>{char ?? "·"}</span>)}
        </div>}
      />
  );
}
