import { startAuthentication, startRegistration, type PublicKeyCredentialRequestOptionsJSON, type PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";
import type { ApiClient } from "@edgechat/sync";
import { browserDeviceName } from "./browser-device-name";

export function assertWithPasskey(options: Record<string, unknown>) {
  return startAuthentication({ optionsJSON: options as unknown as PublicKeyCredentialRequestOptionsJSON });
}

export async function enrollAccountKey(api: ApiClient, password: string) {
  const pending = await api.passkeyRegistrationOptions(password, browserDeviceName());
  const options = pending.options as unknown as PublicKeyCredentialCreationOptionsJSON;
  const response = await startRegistration({ optionsJSON: options });
  await api.registerPasskey({ challenge_id: pending.challenge_id, challenge: options.challenge, response });
}
