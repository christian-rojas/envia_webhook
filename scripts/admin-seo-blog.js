/**
 * SEO del indice del blog (/blogs/noticias).
 *
 * El blog no tiene campo de SEO en el admin de Shopify (a diferencia de las
 * paginas y los articulos), asi que se le ponen metafields:
 *   - seo.title       -> el <title> y el og:title
 *   - seo.description -> la meta description
 *
 * Idempotente: se puede correr las veces que haga falta.
 *
 *   node scripts/admin-seo-blog.js
 */
require("dotenv").config();

const BLOG = "gid://shopify/Blog/83483230431";
const TITLE = "Consejos de moda urbana en Chile: tallas, polerones y lluvia | MONDANO";
const DESCRIPTION =
  "Consejos de moda urbana en Chile: como elegir tu talla, que ponerse cuando llueve, como combinar un poleron oversize y como cuidar tu ropa para que dure.";

(async () => {
  const shop = process.env.SHOPIFY_SHOP;
  const tk = await (
    await fetch("https://" + shop + ".myshopify.com/admin/oauth/access_token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: process.env.SHOPIFY_ADMIN_CLIENT_ID,
        client_secret: process.env.SHOPIFY_ADMIN_CLIENT_SECRET,
        grant_type: "client_credentials",
      }),
    })
  ).json();
  const URL_API = "https://" + shop + ".myshopify.com/admin/api/2026-01/graphql.json";
  const g = async (q, v) =>
    await (
      await fetch(URL_API, {
        method: "POST",
        headers: { "X-Shopify-Access-Token": tk.access_token, "Content-Type": "application/json" },
        body: JSON.stringify(v ? { query: q, variables: v } : { query: q }),
      })
    ).json();

  const r = await g(
    "mutation($mf: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $mf) { metafields { key value namespace ownerType } userErrors { code field message } } }",
    {
      mf: [
        { ownerId: BLOG, namespace: "seo", key: "title", type: "single_line_text_field", value: TITLE },
        { ownerId: BLOG, namespace: "seo", key: "description", type: "single_line_text_field", value: DESCRIPTION },
      ],
    }
  );
  if (r.errors) { console.log("  ERROR: " + JSON.stringify(r.errors).slice(0, 400)); return; }
  const res = r.data.metafieldsSet;
  (res.metafields || []).forEach((m) => console.log("  " + m.namespace + "." + m.key + " -> " + m.value));
  if (res.userErrors && res.userErrors.length) console.log("  UE: " + JSON.stringify(res.userErrors).slice(0, 300));
  console.log("  title: " + TITLE.length + " caracteres | description: " + DESCRIPTION.length + " caracteres");
})();
