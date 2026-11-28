/**
 * Packs "cortaviento + poleron" como BUNDLES REALES de Shopify (con
 * componentes), para que el stock se descuente solo al vender.
 *
 *   node scripts/admin-bundles.js            -> dry-run
 *   node scripts/admin-bundles.js --aplicar   -> crea, configura y publica
 *
 * API: productBundleCreate (bundles nativos de Shopify, API 2026-01). Docs:
 * https://shopify.dev/docs/apps/build/product-merchandising/bundles/add-product-fixed-bundle
 *
 * consolidatedOptions consolida la talla del poleron y la del cortaviento en
 * UNA sola opcion "Talla" del pack (las dos prendas van en la misma talla,
 * que es lo que dice la descripcion del pack).
 *
 * OJO: el nombre de la opcion varia entre productos ("Talla", "Tamano"), asi
 * que se lee de cada componente en vez de hardcodear.
 */
require("dotenv").config();

const APLICAR = process.argv.includes("--aplicar");
const ONLINE = "gid://shopify/Publication/78057111775";
const TALLAS = ["XS", "S", "M", "L", "XL", "XXL"];

const PACKS = [
  { poleron: "poleron-nostalgic", cortaviento: "cortaviento-women-crop-pinkadelic", titulo: "Nostalgic + Crop Pinkadelic", precio: "65500" },
  { poleron: "poleron-black-colors", cortaviento: "cortaviento-vintage-1", titulo: "Black Colors + Vintage", precio: "69000" },
];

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
  const TOKEN = tk.access_token;
  const URL_API = "https://" + shop + ".myshopify.com/admin/api/2026-01/graphql.json";

  async function gql(query, variables) {
    const cuerpo = variables ? { query: query, variables: variables } : { query: query };
    for (let i = 0; i < 4; i++) {
      const res = await fetch(URL_API, {
        method: "POST",
        headers: { "X-Shopify-Access-Token": TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify(cuerpo),
      });
      const texto = await res.text();
      if (texto) {
        try {
          const j = JSON.parse(texto);
          if (j.errors) console.log("   (!) " + JSON.stringify(j.errors).slice(0, 280));
          return j;
        } catch (e) {
          return null;
        }
      }
      await new Promise((x) => setTimeout(x, 1500));
    }
    return null;
  }

  const Q_PRODUCTOS = "{ products(first: 130) { nodes { id title handle productType options { id name values } variants(first: 40) { nodes { id title price selectedOptions { name value } } } featuredMedia { preview { image { url } } } } } }";
  const leer = async () => {
    const r = await gql(Q_PRODUCTOS);
    if (!r || !r.data || !r.data.products) return null;
    return new Map(r.data.products.nodes.map((p) => [p.handle, p]));
  };

  let por = await leer();
  if (!por) { console.log("  ERROR: no se pudieron leer los productos"); return; }

  for (const pack of PACKS) {
    const titulo = "Pack Cyber Monday 2026: " + pack.titulo;
    const pol = por.get(pack.poleron);
    const cor = por.get(pack.cortaviento);
    if (!pol || !cor) { console.log("  faltan componentes de " + pack.titulo); continue; }

    const opDe = (prod) => {
      const o = (prod.options || []).find((x) => /talla|tama.no|size/i.test(x.name));
      return o ? { id: o.id, name: o.name } : null;
    };
    const oPol = opDe(pol);
    const oCor = opDe(cor);
    const vPol = pol.variants.nodes.map((v) => v.selectedOptions.map((o) => o.value).join("/"));
    const vCor = cor.variants.nodes.map((v) => v.selectedOptions.map((o) => o.value).join("/"));
    const comunes = TALLAS.filter((t) => vPol.includes(t) && vCor.includes(t));

    // ya existe un pack con ese titulo?
    const existente = [...por.values()].find((p) => p.title === titulo);
    if (existente) {
      console.log("\n  " + pack.titulo + ": ya existe (" + existente.handle + "), se configura");
    } else {
      console.log("\n  " + pack.titulo + ": se crea");
      if (!APLICAR) { console.log("    (dry-run) " + comunes.join(" ") + " | $" + pack.precio); continue; }
      if (!oPol || !oCor) { console.log("    (falta el id de la opcion de talla)"); continue; }
      const input = {
        title: titulo,
        components: [
          { quantity: 1, productId: pol.id, optionSelections: [{ componentOptionId: oPol.id, name: oPol.name, values: comunes }] },
          { quantity: 1, productId: cor.id, optionSelections: [{ componentOptionId: oCor.id, name: oCor.name, values: comunes }] },
        ],
        consolidatedOptions: [
          {
            optionName: "Talla",
            optionSelections: comunes.map((t) => ({
              optionValue: t,
              components: [{ componentOptionValue: t }, { componentOptionValue: t }],
            })),
          },
        ],
      };
      const rb = await gql(
        "mutation($i: ProductBundleCreateInput!) { productBundleCreate(input: $i) { productBundleOperation { id status } userErrors { message field } } }",
        { i: input }
      );
      if (!rb || !rb.data || !rb.data.productBundleCreate) { console.log("    ERROR creando el bundle"); continue; }
      const ue = rb.data.productBundleCreate.userErrors;
      if (ue && ue.length) { console.log("    ERROR bundle: " + JSON.stringify(ue).slice(0, 260)); continue; }
      console.log("    bundle creado (op " + rb.data.productBundleCreate.productBundleOperation.id + ")");
      // esperar a que la operacion se materialice
      por = await leer();
      let packAhora = [...por.values()].find((p) => p.title === titulo);
      for (let i = 0; i < 12 && !packAhora; i++) {
        await new Promise((x) => setTimeout(x, 5000));
        por = await leer();
        packAhora = [...por.values()].find((p) => p.title === titulo);
      }
      if (!packAhora) { console.log("    (el bundle todavia no aparece; se dejara para la proxima corrida)"); continue; }
    }
  }

  if (!APLICAR) {
    console.log("\n  (dry-run: no se escribio nada. Usa --aplicar)");
    return;
  }

  // configurar precio, imagen y publicacion
  por = await leer();
  for (const pack of PACKS) {
    const titulo = "Pack Cyber Monday 2026: " + pack.titulo;
    const p = [...por.values()].find((x) => x.title === titulo);
    if (!p) { console.log("  " + pack.titulo + ": no aparece, se deja pendiente"); continue; }
    if (p.variants.nodes.length) {
      const lits = p.variants.nodes.map((v) => '{id: "' + v.id + '", price: "' + pack.precio + '"}').join(", ");
      const ru = await gql(
        "mutation($id: ID!) { productVariantsBulkUpdate(productId: $id, variants: [" + lits + "], allowPartialUpdates: true) { productVariants { id title price } userErrors { message field } } }",
        { id: p.id }
      );
      console.log("  " + pack.titulo.slice(0, 32) + " precio: " + (ru && ru.data ? (ru.data.productVariantsBulkUpdate.productVariants || []).map((v) => v.title + " $" + v.price).join(" ") : "?"));
    }
    const origen = por.get(pack.cortaviento);
    const img = origen && origen.featuredMedia ? origen.featuredMedia.preview.image.url : null;
    if (img && !p.featuredMedia) {
      const rm = await gql(
        'mutation($id: ID!, $url: String!) { productSet(input: {id: $id, files: [{contentType: IMAGE, originalSource: $url, alt: "' + pack.titulo + '"}]}, synchronous: true) { product { id featuredMedia { preview { image { url } } } } userErrors { message field } } }',
        { id: p.id, url: img }
      );
      const fm = rm && rm.data ? rm.data.productSet.product.featuredMedia : null;
      console.log("  " + pack.titulo.slice(0, 32) + " imagen: " + (fm ? "ok" : "sin imagen"));
    }
    const rp = await gql(
      "mutation($id: ID!, $p: ID!) { publishablePublish(id: $id, input: {publicationId: $p}) { userErrors { message } } }",
      { id: p.id, p: ONLINE }
    );
    console.log("  " + pack.titulo.slice(0, 32) + " publicar: " + (rp && rp.data && !rp.data.publishablePublish.userErrors.length ? "OK" : "ERROR"));
  }

  // inventario: los packs no controlan stock (los componentes si)
  por = await leer();
  console.log("\n  === packs ===");
  for (const p of [...por.values()].filter((x) => /^Pack/i.test(x.title))) {
    console.log("   " + p.handle + " | " + p.variants.nodes.length + " vars | " + (p.featuredMedia ? "img" : "sin img") + " | " + p.title);
  }
})();
