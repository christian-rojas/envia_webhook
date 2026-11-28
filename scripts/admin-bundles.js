/**
 * Packs de Cyber Monday 2026 como BUNDLES REALES de Shopify, con el mismo
 * modelo que creo el merchant a mano en la app Shopify Bundles:
 *
 *   - 2 opciones: "<Titulo del componente> (Talla)" y "<Titulo del componente> (Tamano)"
 *   - una variante por combinacion de tallas (36 en total)
 *   - cada variante del bundle es la union de 2 variantes componente, con
 *     stock que se descuenta solo (productVariantRelationshipBulkUpdate)
 *   - precio fijo por variante (priceInput)
 *
 *   node scripts/admin-bundles.js            -> dry-run
 *   node scripts/admin-bundles.js --aplicar   -> crea, configura y publica
 *   node scripts/admin-bundles.js --borrar-planos  -> borra los packs sueltos
 */
require("dotenv").config();

const APLICAR = process.argv.includes("--aplicar");
const BORRAR_PLANOS = process.argv.includes("--borrar-planos");
const ONLINE = "gid://shopify/Publication/78057111775";

const PACKS = [
  { poleron: "poleron-nostalgic", cortaviento: "cortaviento-women-crop-pinkadelic", titulo: "Nostalgic + Crop Pinkadelic", precio: "65500" },
  { poleron: "poleron-black-colors", cortaviento: "cortaviento-vintage-1", titulo: "Black Colors + Vintage", precio: "69000" },
];

const DESCRIPCION = (nombrePol, nombreCor, precio, bruto) =>
  "<p>El <strong>" + nombrePol + "</strong> mas el <strong>" + nombreCor + "</strong>, en un solo pack.</p>" +
  "<p><strong>Precio del pack: $" + precio + ".</strong> Las dos prendas por separado cuestan $" + bruto + ": te ahorras <strong>$" + (parseInt(bruto) - parseInt(precio)) + "</strong>.</p>" +
  "<p>Elige la talla de cada prenda por separado: el poleron y el cortaviento son independientes, asi que podes combinarlas como quieras.</p>" +
  "<p>Unisex. Envio a todo Chile. Si te queda la duda con la talla, mira la <a href=\"/pages/guia-de-tallas\">guia de tallas</a> o escribenos al <a href=\"https://wa.me/56929773980\">+56 9 2977 3980</a>.</p>";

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

  const Q = "{ products(first: 130) { nodes { id title handle productType options { id name values } variants(first: 60) { nodes { id title price selectedOptions { name value } } } featuredMedia { preview { image { url } } } } } }";
  const leer = async () => {
    const r = await gql(Q);
    if (!r || !r.data || !r.data.products) return null;
    return r.data.products.nodes;
  };

  let productos = await leer();
  if (!productos) { console.log("  ERROR: no se pudieron leer los productos"); return; }

  for (const pack of PACKS) {
    const titulo = "Pack Cyber Monday 2026: " + pack.titulo;
    const pol = productos.find((p) => p.handle === pack.poleron);
    const cor = productos.find((p) => p.handle === pack.cortaviento);
    if (!pol || !cor) { console.log("  faltan componentes de " + pack.titulo); continue; }

    const opDe = (prod) => (prod.options || []).find((o) => /talla|tama|size/i.test(o.name));
    const oPol = opDe(pol);
    const oCor = opDe(cor);
    if (!oPol || !oCor) { console.log("  (opcion de talla no encontrada en " + pack.titulo + ")"); continue; }
    const nPol = pol.title + " (" + oPol.name + ")";
    const nCor = cor.title + " (" + oCor.name + ")";

    const idDe = (prod, op, valor) => {
      const v = prod.variants.nodes.find((x) => x.selectedOptions.some((s) => s.name === op.name && s.value === valor));
      return v ? v.id : null;
    };
    const combinaciones = [];
    for (const vp of oPol.values) {
      for (const vc of oCor.values) {
        const idPol = idDe(pol, oPol, vp);
        const idCor = idDe(cor, oCor, vc);
        if (idPol && idCor) combinaciones.push({ vp: vp, vc: vc, idPol: idPol, idCor: idCor });
      }
    }
    console.log("\n  " + pack.titulo + " | " + combinaciones.length + " combinaciones | $" + pack.precio);
    console.log("    " + nPol + "  x  " + nCor);
    if (!APLICAR) continue;

    // 1) producto: reusar si ya tiene las 2 opciones, si no crear
    let bundleId = null;
    let delProducto = productos.find((p) => p.title === titulo);
    if (delProducto && (delProducto.options || []).length === 2) {
      bundleId = delProducto.id;
      console.log("    se reusa " + delProducto.handle);
    } else {
      if (delProducto) {
        await gql('mutation($id: ID!) { productDelete(input: {id: $id}) { deletedProductId userErrors { message } } }', { id: delProducto.id });
        console.log("    pack anterior borrado");
      }
      const r1 = await gql(
        "mutation($p: ProductCreateInput!) { productCreate(product: $p) { product { id handle } userErrors { message field } } }",
        {
          p: {
            title: titulo,
            handle: "pack-cyber-monday-2026-" + pack.poleron.replace(/^poleron-/, "") + "-" + pack.cortaviento.replace(/^cortaviento-/, ""),
            productType: "Pack",
            status: "ACTIVE",
            descriptionHtml: DESCRIPCION(pol.title, cor.title, pack.precio, String(parseInt(pol.variants.nodes[0].price) + parseInt(cor.variants.nodes[0].price))),
            tags: ["cortaviento", "cyber-monday-2026", "polerones"],
            productOptions: [
              { name: nPol, values: oPol.values.map((v) => ({ name: v })) },
              { name: nCor, values: oCor.values.map((v) => ({ name: v })) },
            ],
            seo: {
              title: "Pack Cortaviento + Polerón | Cyber Monday 2026 | MONDANO",
              description: "Pack de cortaviento impermeable + polerón con 10% de descuento. Elige la talla de cada prenda. Unisex, XS a XXL. Envío a todo Chile.",
            },
          },
        }
      );
      if (!r1 || !r1.data || !r1.data.productCreate) { console.log("    ERROR creando el producto"); continue; }
      bundleId = r1.data.productCreate.product.id;
      console.log("    producto creado " + bundleId);
    }

    // 2) variantes que falten
    productos = await leer();
    delProducto = productos.find((p) => p.id === bundleId);
    const existentes = delProducto ? delProducto.variants.nodes : [];
    const tiene = (vp, vc) =>
      existentes.some((v) => {
        const sel = v.selectedOptions || [];
        return sel.some((x) => x.name === nPol && x.value === vp) && sel.some((x) => x.name === nCor && x.value === vc);
      });
    const faltan = combinaciones.filter((c) => !tiene(c.vp, c.vc));
    if (faltan.length) {
      const r2 = await gql(
        "mutation($id: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkCreate(productId: $id, variants: $v) { productVariants { id title price } userErrors { field message } } }",
        {
          id: bundleId,
          v: faltan.map((c) => ({
            optionValues: [
              { optionName: nPol, name: c.vp },
              { optionName: nCor, name: c.vc },
            ],
            price: pack.precio,
            taxable: true,
          })),
        }
      );
      const uv = r2 && r2.data ? r2.data.productVariantsBulkCreate.userErrors : [];
      console.log("    variantes creadas: " + (r2 && r2.data ? (r2.data.productVariantsBulkCreate.productVariants || []).length : 0) + (uv && uv.length ? " | UE " + JSON.stringify(uv).slice(0, 200) : ""));
    } else {
      console.log("    variantes: ya estaban las " + existentes.length);
    }

    // 3) relaciones con los componentes (primero limpias: si se asocian dos
    // veces, el stock de cada prenda se descuenta duplicado)
    await gql(
      "mutation($input: [ProductVariantRelationshipUpdateInput!]!) { productVariantRelationshipBulkUpdate(input: $input) { userErrors { message } } }",
      { input: [{ parentProductId: bundleId, removeAllProductVariantRelationships: true }] }
    );

    // 4) precio de todas (despues de las relaciones: priceInput recalcula la
    // suma de los componentes y pisa el precio del pack)
    productos = await leer();
    delProducto = productos.find((p) => p.id === bundleId);
    const vars = delProducto ? delProducto.variants.nodes : [];

    const varDe = (vp, vc) => {
      for (const v of vars) {
        const sel = v.selectedOptions || [];
        if (sel.some((x) => x.name === nPol && x.value === vp) && sel.some((x) => x.name === nCor && x.value === vc)) return v;
      }
      return null;
    };
    const inputs = [];
    for (const c of combinaciones) {
      const pv = varDe(c.vp, c.vc);
      if (!pv) continue;
      inputs.push({
        parentProductVariantId: pv.id,
        productVariantRelationshipsToCreate: [
          { id: c.idPol, quantity: 1 },
          { id: c.idCor, quantity: 1 },
        ],
      });
    }
    const r3 = await gql(
      "mutation($input: [ProductVariantRelationshipUpdateInput!]!) { productVariantRelationshipBulkUpdate(input: $input) { parentProductVariants { id productVariantComponents(first: 5) { nodes { id quantity productVariant { id } } } } userErrors { code field message } } }",
      { input: inputs }
    );
    if (!r3 || !r3.data || !r3.data.productVariantRelationshipBulkUpdate) { console.log("    ERROR asociando componentes"); continue; }
    const ur = r3.data.productVariantRelationshipBulkUpdate.userErrors;
    const padres = r3.data.productVariantRelationshipBulkUpdate.parentProductVariants || [];
    const con2 = padres.filter((p) => p.productVariantComponents && p.productVariantComponents.nodes.length === 2).length;
    console.log("    componentes: " + con2 + "/" + padres.length + " variantes con sus 2 prendas" + (ur && ur.length ? " | UE " + JSON.stringify(ur).slice(0, 200) : ""));

    // 5) precio del pack (despues de asociar los componentes)
    if (vars.length) {
      const lits = vars.map((v) => '{id: "' + v.id + '", price: "' + pack.precio + '"}').join(", ");
      const ru = await gql(
        "mutation($id: ID!) { productVariantsBulkUpdate(productId: $id, variants: [" + lits + "], allowPartialUpdates: true) { productVariants { id title price } userErrors { message } } }",
        { id: bundleId }
      );
      const ps = ru && ru.data ? ru.data.productVariantsBulkUpdate.productVariants || [] : [];
      console.log("    precio: " + ps.length + " variantes a $" + pack.precio + (ps.length && ps[0].price !== pack.precio ? " | OJO: quedo en " + ps[0].price : ""));
    }

    // 5) imagen y publicacion
    const img = cor.featuredMedia ? cor.featuredMedia.preview.image.url : null;
    if (img) {
      // el producto se acaba de modificar: productSet lo rechaza por un rato
      await new Promise((x) => setTimeout(x, 8000));
      const rm = await gql(
        'mutation($id: ID!, $url: String!) { productSet(input: {id: $id, files: [{contentType: IMAGE, originalSource: $url, alt: "' + pack.titulo + '"}]}, synchronous: true) { product { id featuredMedia { preview { image { url } } } } userErrors { message field } } }',
        { id: bundleId, url: img }
      );
      const fm = rm && rm.data && rm.data.productSet ? rm.data.productSet.product.featuredMedia : null;
      console.log("    imagen: " + (fm ? "ok" : "sin imagen"));
    }
    await new Promise((x) => setTimeout(x, 3000));
    const rp = await gql(
      "mutation($id: ID!, $p: ID!) { publishablePublish(id: $id, input: {publicationId: $p}) { userErrors { message } } }",
      { id: bundleId, p: ONLINE }
    );
    console.log("    publicar: " + (rp && rp.data && !rp.data.publishablePublish.userErrors.length ? "OK" : "ERROR"));
  }

  if (!APLICAR) { console.log("\n  (dry-run: no se escribio nada. Usa --aplicar)"); return; }

  productos = await leer();
  if (BORRAR_PLANOS) {
    for (const p of productos.filter((x) => /^Pack Cyber Monday 2026: Manga/.test(x.title))) {
      const d = await gql('mutation($id: ID!) { productDelete(input: {id: $id}) { deletedProductId userErrors { message } } }', { id: p.id });
      console.log("  pack duplicado borrado: " + (d && d.data ? d.data.productDelete.deletedProductId : "?") + " (" + p.title.slice(0, 44) + ")");
    }
    productos = await leer();
  }

  console.log("\n  === packs finales ===");
  for (const p of productos.filter((x) => /^Pack/i.test(x.title))) {
    console.log("   " + p.handle + " | " + p.variants.nodes.length + " vars | " + (p.featuredMedia ? "img" : "sin img") + " | " + p.title);
  }
})();
