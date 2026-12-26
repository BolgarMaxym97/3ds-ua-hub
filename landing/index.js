// The page is in public/. www. and plain http lead to the one address, https://uagamehub.com.
export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname === "www.uagamehub.com" || (url.hostname === "uagamehub.com" && url.protocol === "http:")) {
      return Response.redirect(`https://uagamehub.com${url.pathname}${url.search}`, 301);
    }
    return env.ASSETS.fetch(request);
  },
};
