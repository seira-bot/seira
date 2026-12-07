/** A Bot API call on a Team Cloud, sent again while it answers 401. After a start, a person's key works once the Admin's
 * roster check names them in this run, and a new team session asks within 10 s (server/host/key-maker.ts). A 401 starts
 * nothing. Use it with a fixture whose Admin answers the roster check (`team.roster`). */
export async function untilKeyWorks(send: () => Promise<Response>, timeoutMs = 30_000): Promise<Response> {
  const end = Date.now() + timeoutMs;
  let answer = await send();
  while (answer.status === 401 && Date.now() < end) {
    await answer.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, 500));
    answer = await send();
  }
  return answer;
}
