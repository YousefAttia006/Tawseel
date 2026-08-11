import "jsr:@supabase/functions-js/edge-runtime.d.ts";

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  // intent_id is our UUID passed when building the redirection_url
  const intentId = url.searchParams.get("intent_id") || "";

  // JavaScript-based redirect back to the Capacitor app.
  // WKWebView handles the capacitor:// custom scheme natively.
  // The 600ms fallback covers dev/browser environments.
  // HashRouter: route must live in the URL hash so the Capacitor webview loads
  // index.html (the only file that exists) and React resolves the route client-side.
  const path = `/#/payment-complete/${intentId}`;
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Tawseel — Payment</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#f7f7f5}
    .wrap{text-align:center;padding:2rem}
    .ring{width:48px;height:48px;border:3px solid #e0e0e0;border-top-color:#00C878;border-radius:50%;animation:spin .8s linear infinite;margin:0 auto 1.2rem}
    @keyframes spin{to{transform:rotate(360deg)}}
    p{color:#666;font-size:.9rem}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="ring"></div>
    <p>Returning to app&hellip;</p>
  </div>
  <script>
    (function(){
      var path = ${JSON.stringify(path)};
      window.location.replace('capacitor://localhost' + path);
      setTimeout(function(){ window.location.replace('http://localhost:8081' + path); }, 600);
    })();
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
});
