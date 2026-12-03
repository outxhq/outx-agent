// Preloaded into the server process by test/server.test.ts, so the server
// never reaches the real API. Every request is answered with the URL and the
// headers it carried, except the profile fetch, which answers with the API's
// extension_required 403. When OUTX_TEST_FETCH_LOG names a file, each request
// URL is appended to it, so a test can prove a call made no request.
import { appendFileSync } from "node:fs";

globalThis.fetch = async (url, init = {}) => {
  if (process.env.OUTX_TEST_FETCH_LOG) appendFileSync(process.env.OUTX_TEST_FETCH_LOG, `${String(url)}\n`);
  if (String(url).endsWith("/linkedin-agent/fetch-profile")) {
    return new Response(
      JSON.stringify({
        error: "Plugin installation required",
        code: "extension_required",
        message:
          "This endpoint needs the OutX Chrome extension active on a team account in the last 48 hours, on every plan.",
        next_steps: [
          {
            action: "install_extension",
            description: "Install the OutX Chrome extension on a team member's browser and keep it running.",
            url: "https://chromewebstore.google.com/detail/outxai-track-linkedin-pos/epnimaeheelhgeelbppbfkjegklflakj",
          },
        ],
      }),
      { status: 403 }
    );
  }
  return new Response(JSON.stringify({ url: String(url), headers: init.headers ?? {} }), { status: 200 });
};
