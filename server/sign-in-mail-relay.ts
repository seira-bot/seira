// Sign-in codes sent through the Seira push relay, for a server with no mail server of its own. The relay gets the
// address and the code of each email and keeps neither. Security invariant: the installation credential goes only to the
// relay origin that issued it, and neither it, the address nor the code is logged.
import { LOGGED_CODE, postToRelay, type PhonePushAccessSource } from "./phone-push-access.ts";
import { createSignInCodes, type CodeDelivery, type MailLanguage, type SignInMail } from "./sign-in-mail.ts";

export const SIGN_IN_MAIL_PATH = "/v1/installations/self/sign-in-mail";

/** The first language of an `Accept-Language` header that the relay's email comes in; English otherwise. */
export function mailLanguage(header: string | string[] | undefined): MailLanguage {
  const first = (Array.isArray(header) ? header[0] : header)?.split(",")[0]?.trim().toLowerCase() ?? "";
  if (first.startsWith("pt")) return "pt-br";
  if (first.startsWith("id")) return "id";
  return "en";
}

export function createRelaySignInMail(options: {
  access: () => Pick<PhonePushAccessSource, "current" | "ensure" | "refused">;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): SignInMail {
  const fetchImpl = options.fetchImpl ?? fetch;
  // Returns the sanitized reason a code did not go out, or null when the relay took it.
  const relay = async ({ email, code, language }: CodeDelivery): Promise<string | null> => {
    const access = options.access();
    await access.ensure();
    const send = async () => {
      const current = access.current();
      if (!current) return null;
      return { credential: current.credential, answer: await postToRelay(fetchImpl, current.relay, SIGN_IN_MAIL_PATH, { v: 1, to: email, code, lang: language }, current.credential) };
    };
    let sent = await send();
    if (!sent) return "the server has no push relay credential";
    if (sent.answer?.status === 401) {
      access.refused(sent.credential);
      await access.ensure();
      // A new credential may not exist yet: the access waits before it enrolls again.
      const renewed = access.current();
      if (renewed && renewed.credential !== sent.credential) {
        sent = (await send()) ?? sent;
        if (sent.answer?.status === 401) access.refused(sent.credential);
      }
    }
    const answer = sent.answer;
    if (answer?.status === 202) return null;
    return answer ? `the relay answered ${answer.status}${answer.code && LOGGED_CODE.test(answer.code) ? ` ${answer.code}` : ""}` : "the relay could not be reached";
  };
  return createSignInCodes({
    ...(options.now ? { now: options.now } : {}),
    // Security invariant: the answer to the person never depends on the relay's result, so it cannot show whether an address is known or stopped.
    deliver(delivery) {
      void relay(delivery).then(
        (failure) => {
          if (failure === null) return;
          delivery.spoil();
          console.warn(`sign-in code not sent: ${failure}`);
        },
        () => {
          delivery.spoil();
          console.warn("sign-in code not sent: the relay could not be reached");
        },
      );
      return Promise.resolve();
    },
  });
}
