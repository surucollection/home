import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://suru.com.np",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const NCM_TOKEN = Deno.env.get("NCM_TOKEN")!;
const NCM_BASE = "https://nepalcanmove.com";

function getUserId(req: Request): string | null {
  const auth = req.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  try {
    const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return payload.sub || null;
  } catch { return null; }
}

async function supabase(path: string, init: RequestInit = {}, bearer = SERVICE_ROLE_KEY) {
  return fetch(SUPABASE_URL + "/rest/v1/" + path, {
    ...init,
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: "Bearer " + bearer,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
}

async function requireAdmin(req: Request) {
  const userId = getUserId(req);
  if (!userId) throw new Error("Unauthorized");
  const r = await supabase(
    "admin_users?id=eq." + encodeURIComponent(userId) +
    "&is_active=eq.true&role=in.(admin,manager)&select=id"
  );
  if (!r.ok) {
    const detail = await r.text();
    console.error("Admin service-role lookup failed", r.status, detail);
    throw new Error("Unable to verify administrator");
  }
  const rows = await r.json();
  if (!rows?.length) throw new Error("Administrator access required");
}

let ncmQueue = Promise.resolve();

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ncmRequest(path: string, init: RequestInit = {}, base = NCM_BASE) {
  if (!NCM_TOKEN) throw new Error("NCM_TOKEN secret is not configured");

  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(base + path, {
      ...init,
      headers: {
        Authorization: "Token " + NCM_TOKEN,
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "NepalCanMovePHPSDK",
        ...(init.headers || {}),
      },
    });

    if (response.status !== 429 || attempt === 2) return response;

    const retryAfter = Number(response.headers.get("Retry-After") || 0);
    const waitMs = Math.max(1100, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0);
    await response.arrayBuffer().catch(() => {});
    await sleep(waitMs);
  }

  throw new Error("NCM request failed after retry");
}

async function ncm(path: string, init: RequestInit = {}, base = NCM_BASE) {
  const run = () => ncmRequest(path, init, base);
  const next = ncmQueue.catch(() => {}).then(run);
  ncmQueue = next.then(() => undefined, () => undefined);
  return next;
}

async function ncmJson(path: string, init: RequestInit = {}, base = NCM_BASE) {
  const r = await ncm(path, init, base);
  const text = await r.text();
  let body: any = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  const contentType = r.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json") && /^\s*</.test(text)) {
    throw new Error("NCM returned a non-JSON response from " + path + " (HTTP " + r.status + ")");
  }
  if (!r.ok) {
    console.error("NCM upstream error", r.status, body);
    const message = body?.Error || body?.message || body?.detail || ("NCM API error (" + r.status + ")");
    const detail = typeof message === "string" ? message : JSON.stringify(message);
    throw new Error("NCM API error (" + r.status + "): " + detail);
  }
  return body;
}

function normalizeNcmDeliveryType(type: string): string {
  const map: Record<string, string> = {
    Door2Door: "Pickup/Collect",
    Branch2Door: "Send",
    Door2Branch: "D2B",
    Branch2Branch: "B2B",
  };
  return map[String(type || "").trim()] || String(type || "").trim();
}


function extractNcmTrackingId(value: any): string {
  const keys = ["tracking_id","trackingId","track_id","trackId","trackingid","trackid","tracking_number","trackingNumber"];
  const seen = new Set<any>();
  const walk = (v: any): string => {
    if (!v || typeof v !== "object" || seen.has(v)) return "";
    seen.add(v);
    if (Array.isArray(v)) {
      for (const item of v) {
        const found = walk(item);
        if (found) return found;
      }
      return "";
    }
    for (const key of keys) {
      const candidate = v[key];
      if (candidate !== undefined && candidate !== null && String(candidate).trim()) return String(candidate).trim();
    }
    for (const value of Object.values(v)) {
      const found = walk(value);
      if (found) return found;
    }
    return "";
  };
  return walk(value);
}

function mapNcmStatus(raw: string): string | null {
  const s = String(raw || "").toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (s.includes("cancel")) return "cancelled";
  if (s.includes("return")) return "returned";
  if (/\b(sent for delivery|out for delivery|on delivery|delivery in progress|delivery attempted|attempted delivery|unable to deliver|not delivered|undelivered|delivery failed|failed delivery|pending delivery)\b/.test(s)) return "shipped";
  if (s === "delivered" || /\b(successfully delivered|delivered successfully|delivered to (the )?(customer|recipient)|order delivered|shipment delivered|delivery successful)\b/.test(s)) return "delivered";
  if (s.includes("deliver") || s.includes("delivery")) return "shipped";
  if (s.includes("pickup order created") || s.includes("order created") || s.includes("created") || s.includes("process") || s.includes("warehouse") || s.includes("assigned")) return "processing";
  if (s.includes("pickup") || s.includes("transit") || s.includes("dispatch") || s.includes("arriv")) return "shipped";
  return null;
}

async function getOrder(orderId: string, _bearer: string = SERVICE_ROLE_KEY) {
  const r = await supabase("orders?id=eq." + encodeURIComponent(orderId) + "&select=*", {}, SERVICE_ROLE_KEY);
  if (!r.ok) {
    const detail = await r.text();
    throw new Error("Unable to load order" + (detail ? ": " + detail.slice(0, 500) : ""));
  }
  const rows = await r.json();
  if (!rows?.length) throw new Error("Order not found");
  return rows[0];
}

async function getOrderItems(orderId: string, _bearer: string = SERVICE_ROLE_KEY) {
  const r = await supabase("order_items?order_id=eq." + encodeURIComponent(orderId) + "&select=product_name,product_code,size,color,quantity", {}, SERVICE_ROLE_KEY);
  if (!r.ok) {
    const detail = await r.text();
    throw new Error("Unable to load order items" + (detail ? ": " + detail.slice(0, 500) : ""));
  }
  return await r.json();
}

async function updateOrder(orderId: string, patch: Record<string, unknown>, _bearer: string = SERVICE_ROLE_KEY) {
  const r = await supabase("orders?id=eq." + encodeURIComponent(orderId), {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify(patch),
  }, SERVICE_ROLE_KEY);
  if (!r.ok) throw new Error(await r.text());
  const rows = await r.json();
  return rows?.[0] || null;
}

async function archiveCancelledNcmShipment(order: Record<string, any>) {
  const ncmOrderId = Number(order.ncm_order_id);
  if (!order.ncm_order_id || !Number.isFinite(ncmOrderId)) return;

  const record = {
    order_id: order.id,
    order_number: String(order.order_number || order.id),
    ncm_order_id: ncmOrderId,
    tracking_id: order.ncm_tracking_id || null,
    ncm_status: String(order.ncm_status || "Cancelled"),
    delivery_charge: order.ncm_delivery_charge ?? null,
    delivery_type: order.ncm_delivery_type || null,
    source_branch: order.ncm_source_branch || null,
    destination_branch: order.ncm_destination_branch || null,
    ncm_created_at: order.ncm_created_at || null,
    ncm_last_sync_at: order.ncm_last_sync_at || null,
    ncm_response: order.ncm_response || null,
    archived_at: new Date().toISOString(),
  };

  const r = await supabase("ncm_shipment_history?on_conflict=order_id,ncm_order_id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(record),
  }, SERVICE_ROLE_KEY);
  if (!r.ok) {
    throw new Error("Could not archive cancelled NCM shipment: " + (await r.text()).slice(0, 500));
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    await requireAdmin(req);
    const url = new URL(req.url);
    let requestBody: any = {};
    if (req.method === "POST") {
      try { requestBody = await req.clone().json(); } catch { requestBody = {}; }
    }
    const action = url.searchParams.get("action") || requestBody.action || (req.method === "GET" ? "branches" : "create");

    if (action === "branches") {
      const candidates = [[NCM_BASE, "/api/v2/branches"], [NCM_BASE, "/api/v2/branches/"], ["https://portal.nepalcanmove.com/api", "/v2/branches"], ["https://portal.nepalcanmove.com/api", "/v2/branches/"]];
      const errors: string[] = [];
      for (const [base, path] of candidates) {
        try {
          return json(await ncmJson(path, {}, base));
        } catch (e) {
          errors.push((base + path) + ": " + (e instanceof Error ? e.message : String(e)));
        }
      }
      throw new Error("NCM branch API unavailable. " + errors.join(" | "));
    }

    if (action === "rate") {
      const source = url.searchParams.get("source") || requestBody.source;
      const destination = url.searchParams.get("destination") || requestBody.destination;
      const type = url.searchParams.get("type") || requestBody.type || "Door2Door";
      const ncmType = normalizeNcmDeliveryType(type);
      if (!source || !destination) return json({ error: "source and destination are required" }, 400);
      const query = "?creation=" + encodeURIComponent(source) + "&destination=" + encodeURIComponent(destination) + "&type=" + encodeURIComponent(ncmType);
      const candidates = [[NCM_BASE, "/api/v1/shipping-rate" + query], ["https://portal.nepalcanmove.com/api", "/v1/shipping-rate" + query]];
      const errors: string[] = [];
      for (const [base, path] of candidates) {
        try {
          const result = await ncmJson(path, {}, base);
          const charge = Number(result?.charge ?? result?.delivery_charge ?? result?.data?.charge ?? result?.data?.delivery_charge ?? 0);
          return json({ ...result, charge: Number.isFinite(charge) ? charge : 0 });
        }
        catch (e) { errors.push((base + path) + ": " + (e instanceof Error ? e.message : String(e))); }
      }
      throw new Error("NCM shipping rate API unavailable. " + errors.join(" | "));
    }

    if (action === "configure-webhook" || action === "test-webhook") {
      const webhookSecret = Deno.env.get("NCM_WEBHOOK_SECRET");
      if (!webhookSecret) throw new Error("NCM_WEBHOOK_SECRET secret is not configured");
      const webhookUrl = SUPABASE_URL + "/functions/v1/ncm-webhook?secret=" + encodeURIComponent(webhookSecret);
      const endpoint = action === "test-webhook" ? "/v2/vendor/webhook/test" : "/v2/vendor/webhook";
      const r = await ncm(endpoint, {
        method: "POST",
        body: JSON.stringify({ webhook_url: webhookUrl })
      });
      const textBody = await r.text();
      let body: any = {};
      try { body = textBody ? JSON.parse(textBody) : {}; } catch { body = { raw: textBody }; }
      return json({
        success: r.ok,
        action,
        webhook_url: webhookUrl,
        ncm_status: r.status,
        ncm_response: body
      });
    }

    if (action === "ticket_history") {
      const historyResponse = await supabase(
        "ncm_support_tickets?select=id,ticket_id,ticket_type,message,ticket_status,created_at&order=created_at.desc&limit=30",
        {},
        SERVICE_ROLE_KEY
      );
      if (!historyResponse.ok) {
        throw new Error("Unable to load NCM ticket history: " + (await historyResponse.text()).slice(0, 400));
      }
      return json({ success: true, tickets: await historyResponse.json() });
    }

    if (action === "create_ticket") {
      const body = requestBody;
      const ticketType = String(body.ticket_type || "").trim();
      const portalBase = "https://portal.nepalcanmove.com";
      let ncmResponse: any;
      let storedMessage = "";

      if (ticketType === "COD Transfer") {
        const bankName = String(body.bank_name || "").trim();
        const bankAccountName = String(body.bank_account_name || "").trim();
        const bankAccountNumber = String(body.bank_account_number || "").trim();
        if (!bankName || !bankAccountName || !bankAccountNumber) {
          throw new Error("Bank name, account holder name, and account number are all required for a COD Transfer ticket.");
        }
        if (bankName.length > 120 || bankAccountName.length > 120 || bankAccountNumber.length > 80) {
          throw new Error("One or more COD bank details are too long. Please check the values and try again.");
        }
        ncmResponse = await ncmJson("/api/v2/vendor/ticket/cod/create", {
          method: "POST",
          body: JSON.stringify({
            bankName,
            bankAccountName,
            bankAccountNumber,
          }),
        }, portalBase);
        // Never persist COD bank account details in Suru Collection's ticket history.
        storedMessage = "COD transfer ticket submitted to NCM.";
      } else {
        const supportedTypes = ["General", "Order Processing", "Return", "Pickup"];
        if (!supportedTypes.includes(ticketType)) {
          throw new Error("Select a supported NCM ticket type.");
        }
        const message = String(body.message || "").trim();
        const relatedReference = String(body.related_reference || "").trim();
        if (message.length < 3) throw new Error("Enter a ticket message with at least 3 characters.");
        if (message.length > 5000) throw new Error("Ticket message must be 5,000 characters or fewer.");
        if (relatedReference.length > 160) throw new Error("Related order or shipment reference is too long.");

        let completeMessage = message;
        if (ticketType === "Pickup") {
          const packetCount = Number(body.pickup_packets);
          const pickupBranch = String(body.pickup_branch || "").trim();
          const pickupAddress = String(body.pickup_address || "").trim();
          if (!Number.isInteger(packetCount) || packetCount < 1) {
            throw new Error("A valid number of pickup packets (at least 1) is required.");
          }
          if (!pickupBranch || pickupBranch.length > 160) {
            throw new Error("Select a valid NCM pickup branch.");
          }
          if (!pickupAddress || pickupAddress.length > 500) {
            throw new Error("A pickup address of 500 characters or fewer is required.");
          }
          completeMessage =
            "PICKUP REQUEST\n" +
            "Number of packets: " + packetCount + "\n" +
            "Nearest NCM branch for pickup: " + pickupBranch + "\n" +
            "Pickup address: " + pickupAddress + "\n\n" +
            "Message: " + message;
        }
        if (relatedReference) {
          completeMessage = "Related order / NCM shipment: " + relatedReference + "\n\n" + completeMessage;
        }
        if (completeMessage.length > 6500) {
          throw new Error("Pickup details and message are too long. Please shorten them and try again.");
        }
        ncmResponse = await ncmJson("/api/v2/vendor/ticket/create", {
          method: "POST",
          body: JSON.stringify({
            ticket_type: ticketType,
            message: completeMessage,
          }),
        }, portalBase);
        storedMessage = completeMessage;
      }

      const ticketIdValue = ncmResponse?.ticket ??
        ncmResponse?.ticket_id ??
        ncmResponse?.ticketId ??
        ncmResponse?.id ??
        ncmResponse?.data?.ticket ??
        ncmResponse?.data?.ticket_id ??
        ncmResponse?.data?.ticketId ??
        ncmResponse?.data?.id ??
        null;
      const ticketId = ticketIdValue === null || ticketIdValue === undefined
        ? null
        : String(ticketIdValue);
      const userId = getUserId(req);
      let persistenceWarning: string | null = null;
      const saved = await supabase("ncm_support_tickets", {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          ticket_id: ticketId,
          ticket_type: ticketType,
          message: storedMessage,
          ticket_status: "submitted",
          created_by: userId,
        }),
      }, SERVICE_ROLE_KEY);
      if (!saved.ok) {
        persistenceWarning = "NCM accepted the ticket, but Suru Collection could not save the local history record: " + (await saved.text()).slice(0, 350);
        console.error("NCM ticket history persistence failed", persistenceWarning);
      }

      return json({
        success: true,
        ticket_id: ticketId,
        ticket_type: ticketType,
        ncm_response: {
          ticket: ticketId,
          message: typeof ncmResponse?.message === "string" ? ncmResponse.message : null,
        },
        persistence_warning: persistenceWarning,
        message: "Ticket submitted to Nepal Can Move" + (ticketId ? " (ticket #" + ticketId + ")." : "."),
      });
    }

    if (action === "sync") {
      const body = requestBody;
      const userToken = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
      if (!userToken) throw new Error("Unauthorized");
      const order = await getOrder(body.order_id, userToken);
      if (!order.ncm_order_id) throw new Error("This order has no NCM shipment");
      if (/^(cancelled|canceled)$/i.test(String(order.ncm_status || "").trim())) {
        return json({ order, history: null, preserved_cancelled: true });
      }
      let orderDetails: any = null;
      let trackingId = "";
      const detailErrors: string[] = [];
      for (const [base, path] of [
        [NCM_BASE, "/api/v1/order?id=" + encodeURIComponent(order.ncm_order_id)],
        ["https://portal.nepalcanmove.com", "/api/v1/order?id=" + encodeURIComponent(order.ncm_order_id)],
      ]) {
        try {
          orderDetails = await ncmJson(path, {}, base);
          trackingId = extractNcmTrackingId(orderDetails);
          if (trackingId) break;
        } catch (e) {
          detailErrors.push(base + path + ": " + (e instanceof Error ? e.message : String(e)));
        }
      }

      let history: any;
      const statusErrors: string[] = [];
      for (const [base, path] of [
        [NCM_BASE, "/api/v1/order/status?id=" + encodeURIComponent(order.ncm_order_id)],
        ["https://portal.nepalcanmove.com", "/api/v1/order/status?id=" + encodeURIComponent(order.ncm_order_id)],
      ]) {
        try {
          history = await ncmJson(path, {}, base);
          break;
        } catch (e) {
          statusErrors.push(base + path + ": " + (e instanceof Error ? e.message : String(e)));
        }
      }
      if (!history) throw new Error("NCM status sync failed. " + statusErrors.join(" | "));
      const list = Array.isArray(history) ? history : Array.isArray(history?.results) ? history.results : Array.isArray(history?.data) ? history.data : Array.isArray(history?.history) ? history.history : [];
      const latest = list.slice().sort((a: any,b: any) =>
        new Date(a.added_time || a.addedTime || a.timestamp || 0).getTime() -
        new Date(b.added_time || b.addedTime || b.timestamp || 0).getTime()
      ).pop();
      const rawStatus = latest?.status || latest?.event || order.ncm_status || "";
      const mapped = mapNcmStatus(rawStatus);
      const patch: Record<string, unknown> = {
        ncm_status: String(rawStatus || ""),
        ncm_last_sync_at: new Date().toISOString(),
      };
      if (trackingId && trackingId !== String(order.ncm_order_id)) {
        patch.ncm_tracking_id = trackingId;
      }
      // NCM's "Pickup Order Created" / "Processing" status describes the courier shipment,
      // not the store's packing workflow. Do not downgrade a store order already marked
      // packed back to processing during sync; keep packed until NCM reports real transit
      // or delivery progress.
      const currentStoreStatus = String(order.order_status || "").toLowerCase().trim();
      if (mapped && mapped !== "cancelled" && !(currentStoreStatus === "packed" && mapped === "processing")) {
        patch.order_status = mapped;
      } // Cancelling a shipment alone must not cancel the store order.
      const updated = await updateOrder(order.id, patch, userToken);
      const exResp = await supabase("order_exchanges?order_id=eq."+encodeURIComponent(order.id)+"&select=id,exchange_ncm_order_id,exchange_ncm_tracking_id,exchange_ncm_status,return_ncm_order_id,return_ncm_tracking_id,return_ncm_status");
      const exRows = exResp.ok ? await exResp.json() : [];
      const exchange_sync: any[] = [];
      for (const ex of exRows) {
        const fields: Record<string, unknown> = {};
        for (const kind of ["exchange","return"]) {
          const ncmId = ex[kind+"_ncm_order_id"];
          if (!ncmId) continue;
          try {
            let det: any = null, hist: any = null;
            for (const base of [NCM_BASE,"https://portal.nepalcanmove.com"]) {
              try { det = await ncmJson("/api/v1/order?id="+encodeURIComponent(ncmId),{},base); break; } catch {}
            }
            for (const base of [NCM_BASE,"https://portal.nepalcanmove.com"]) {
              try { hist = await ncmJson("/api/v1/order/status?id="+encodeURIComponent(ncmId),{},base); break; } catch {}
            }
            const arr = Array.isArray(hist)?hist:Array.isArray(hist?.results)?hist.results:Array.isArray(hist?.data)?hist.data:Array.isArray(hist?.history)?hist.history:[];
            arr.sort((a:any,b:any)=>new Date(a.added_time||a.addedTime||a.timestamp||0).getTime()-new Date(b.added_time||b.addedTime||b.timestamp||0).getTime());
            const raw = String(arr[arr.length-1]?.status||arr[arr.length-1]?.event||det?.status||"");
            const track = extractNcmTrackingId(det);
            if(raw) fields[kind+"_ncm_status"]=raw;
            if(track && track!==String(ncmId)) fields[kind+"_ncm_tracking_id"]=track;
            exchange_sync.push({shipment:kind,ncm_order_id:ncmId,status:raw,tracking_id:track||null,synced:!!(raw||track)});
          } catch(e) { exchange_sync.push({shipment:kind,ncm_order_id:ncmId,synced:false,error:e instanceof Error?e.message:String(e)}); }
        }
        if(Object.keys(fields).length) {
          const saved=await supabase("order_exchanges?id=eq."+encodeURIComponent(ex.id),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify(fields)});
          if(!saved.ok) exchange_sync.push({exchange_id:ex.id,saved:false,error:(await saved.text()).slice(0,250)});
        }
      }
      let reverse_return_sync: any = null;
      if (order.ncm_return_order_id) {
        try {
          let reverseDetail: any = null, reverseHistory: any = null;
          for (const base of [NCM_BASE, "https://portal.nepalcanmove.com"]) {
            try { reverseDetail = await ncmJson("/api/v1/order?id=" + encodeURIComponent(order.ncm_return_order_id), {}, base); break; } catch {}
          }
          for (const base of [NCM_BASE, "https://portal.nepalcanmove.com"]) {
            try { reverseHistory = await ncmJson("/api/v1/order/status?id=" + encodeURIComponent(order.ncm_return_order_id), {}, base); break; } catch {}
          }
          const reverseRows = Array.isArray(reverseHistory) ? reverseHistory : Array.isArray(reverseHistory?.results) ? reverseHistory.results : Array.isArray(reverseHistory?.data) ? reverseHistory.data : Array.isArray(reverseHistory?.history) ? reverseHistory.history : [];
          reverseRows.sort((a: any, b: any) => new Date(a.added_time || a.addedTime || a.timestamp || 0).getTime() - new Date(b.added_time || b.addedTime || b.timestamp || 0).getTime());
          const reverseStatus = String(reverseRows[reverseRows.length - 1]?.status || reverseRows[reverseRows.length - 1]?.event || reverseDetail?.status || order.ncm_return_status || "");
          const reverseTracking = extractNcmTrackingId(reverseDetail);
          const reversePatch: Record<string, unknown> = { ncm_return_last_sync_at: new Date().toISOString() };
          if (reverseStatus) reversePatch.ncm_return_status = reverseStatus;
          if (reverseTracking && reverseTracking !== String(order.ncm_return_order_id)) reversePatch.ncm_return_tracking_id = reverseTracking;
          const savedReverse = await updateOrder(order.id, reversePatch, userToken);
          reverse_return_sync = { ncm_return_order_id: order.ncm_return_order_id, status: reverseStatus || null, tracking_id: reverseTracking || null, synced: !!savedReverse };
        } catch (e) {
          reverse_return_sync = { ncm_return_order_id: order.ncm_return_order_id, synced: false, error: e instanceof Error ? e.message : String(e) };
        }
      }
      return json({ order: updated, history, exchange_sync, reverse_return_sync });
    }

    if (action === "create") {
      const body = await req.json();
      const userToken = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
      if (!userToken) throw new Error("Unauthorized");
      const order = await getOrder(body.order_id, userToken);
      const hasPreviousNcmShipment = !!order.ncm_order_id;
      const previousNcmCancelled = /(cancelled|canceled)/i.test(String(order.ncm_status || "").trim());
      if (hasPreviousNcmShipment) {
        // Creating a shipment is an explicit admin action. Keep the previous
        // NCM record for audit, but allow an exchange even if the older shipment
        // is still active. Editing the order alone never reaches this create path.
        await archiveCancelledNcmShipment({
          ...order,
          ncm_status: previousNcmCancelled ? order.ncm_status : ("Replaced by new shipment" + (order.ncm_status ? " (previous status: " + order.ncm_status + ")" : "")),
        });
      }

      const sourceBranch = String(body.source_branch || "").trim();
      const destinationBranch = String(body.destination_branch || "").trim();
      if (!sourceBranch || !destinationBranch) throw new Error("Source and destination NCM branches are required");

      const items = await getOrderItems(order.id, userToken);
      const packageText = items.map((x: any) =>
        String(x.product_name || "") +
        (x.product_code ? " [" + x.product_code + "]" : "") +
        (x.size ? ", " + x.size : "") +
        (x.color ? ", " + x.color : "") +
        " × " + x.quantity
      ).join("; ");

      const customerPhone = String(order.customer_phone || "").replace(/\D/g, "").slice(-10);
      if (!/^9\d{9}$/.test(customerPhone)) {
        throw new Error("Customer phone number is invalid for NCM: " + String(order.customer_phone || "empty"));
      }
      const vrefId = String(order.order_number || order.id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(-15);
      const payload = {
        name: String(order.customer_name || "").slice(0, 100),
        phone: customerPhone,
        phone2: "",
        cod_charge: order.payment_method === "cod" ? String(Math.max(0, Number(order.total || 0) - Number(order.cod_advance_paid || 0) - Number(order.manual_payment_amount || 0))) : "0",
        address: [order.shipping_address, order.city, order.district, order.province, order.postal_code].filter(Boolean).join(", ").slice(0, 500),
        fbranch: sourceBranch,
        branch: destinationBranch,
        package: (packageText || "Suru Collection order").slice(0, 50),
        vref_id: vrefId,
        instruction: order.customer_note || "",
        delivery_type: String(body.delivery_type || order.ncm_delivery_type || "Door2Door"),
        weight: String(body.weight || "1"),
      };

      let response: any;
      const createErrors: string[] = [];
      const createCandidates = [
        [NCM_BASE, "/api/v1/order/create"],
        ["https://portal.nepalcanmove.com", "/api/v1/order/create"],
      ];
      for (const [base, path] of createCandidates) {
        try {
          response = await ncmJson(path, {
            method: "POST",
            body: JSON.stringify(payload),
          }, base);
          break;
        } catch (e) {
          createErrors.push(base + path + ": " + (e instanceof Error ? e.message : String(e)));
        }
      }
      if (!response) throw new Error("NCM shipment creation failed. " + createErrors.join(" | "));

      const ncmOrderId = Number(response?.orderid ?? response?.orderId ?? response?.id);
      if (!Number.isFinite(ncmOrderId)) throw new Error("NCM did not return an order ID: " + JSON.stringify(response));

      let ncmDeliveryCharge = Number(response?.delivery_charge ?? response?.deliveryCharge ?? response?.charge ?? 0);
      if (!Number.isFinite(ncmDeliveryCharge) || ncmDeliveryCharge < 0) ncmDeliveryCharge = 0;
      const merchandiseTotal = Math.max(0, Number(order.subtotal || 0) - Number(order.discount_amount || order.discount || 0));
      if (merchandiseTotal >= 3000 || order.coupon_free_shipping) ncmDeliveryCharge = 0;
      if (merchandiseTotal < 3000 && !order.coupon_free_shipping && ncmDeliveryCharge === 0) {
        try {
          const rateQuery = "?creation=" + encodeURIComponent(sourceBranch) + "&destination=" + encodeURIComponent(destinationBranch) + "&type=" + encodeURIComponent(normalizeNcmDeliveryType(payload.delivery_type));
          const rate = await ncmJson("/api/v1/shipping-rate" + rateQuery);
          const rateCharge = Number(rate?.charge ?? rate?.delivery_charge ?? rate?.data?.charge ?? rate?.data?.delivery_charge ?? 0);
          if (Number.isFinite(rateCharge) && rateCharge > 0) ncmDeliveryCharge = rateCharge;
        } catch (e) { console.warn("Unable to fetch NCM delivery rate after shipment creation", e); }
      }
      const updatedSubtotal = Number(order.subtotal || 0);
      const existingDiscount = Number(order.discount_amount || order.discount || 0);
      const updatedTotal = Math.max(0, updatedSubtotal - existingDiscount + ncmDeliveryCharge);
      const patch = {
        ncm_order_id: ncmOrderId,
        ncm_tracking_id: String(response?.tracking_id ?? response?.trackingId ?? response?.track_id ?? response?.trackId ?? ""),
        ncm_status: "created",
        ncm_delivery_charge: ncmDeliveryCharge,
        shipping_fee: ncmDeliveryCharge,
        total: updatedTotal,
        ncm_delivery_type: String(response?.delivery_type || payload.delivery_type),
        ncm_source_branch: sourceBranch,
        ncm_destination_branch: destinationBranch,
        ncm_created_at: new Date().toISOString(),
        ncm_last_sync_at: new Date().toISOString(),
        ncm_response: response,
        order_status: order.order_status === "pending" || (hasPreviousNcmShipment && previousNcmCancelled && order.order_status === "shipped") ? "processing" : order.order_status,
      };
      const updated = await updateOrder(order.id, patch);
      return json({ success: true, order: updated, ncm: response });
    }

    if (["details","status_history","comments","add_comment","send_alternative_number","cancel_order","return","reverse_pickup","redirect","exchange"].includes(action)) {
      const body = requestBody;
      const userToken = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
      if (!userToken) throw new Error("Unauthorized");
      const order = await getOrder(body.order_id, userToken);
      if (!order.ncm_order_id) throw new Error("This order has no NCM shipment");
      const ncmId = String(order.ncm_order_id);

      const ncmCandidates = (path: string, init: RequestInit = {}) => {
        const candidates: Array<[string,string]> = [
          [NCM_BASE, path],
          ["https://portal.nepalcanmove.com", path],
          ["https://portal.nepalcanmove.com/api", path.replace(/^\/api/, "")],
        ];
        return candidates;
      };
      const callNcmCandidates = async (path: string, init: RequestInit = {}) => {
        const errors: string[] = [];
        for (const [base, candidatePath] of ncmCandidates(path, init)) {
          try {
            return await ncmJson(candidatePath, init, base);
          } catch (e) {
            errors.push(base + candidatePath + ": " + (e instanceof Error ? e.message : String(e)));
          }
        }
        throw new Error("NCM action failed. " + errors.join(" | "));
      };

      if (action === "details") {
        return json({ ncm: await callNcmCandidates("/api/v1/order?id=" + encodeURIComponent(ncmId)) });
      }
      if (action === "status_history") {
        return json({ history: await callNcmCandidates("/api/v1/order/status?id=" + encodeURIComponent(ncmId)) });
      }
      if (action === "comments") {
        const comments = await callNcmCandidates("/api/v1/order/comment?id=" + encodeURIComponent(ncmId));
        const collectText = (value: any): string => {
          if (value === null || value === undefined) return "";
          if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
          if (Array.isArray(value)) return value.map(collectText).join(" ");
          if (typeof value === "object") return Object.entries(value).map(([key, value]) => key + " " + collectText(value)).join(" ");
          return "";
        };
        const commentText = collectText(comments).toLowerCase();
        const cancellationConfirmed = /\bcancelled\b|\bcanceled\b|cancellation\\s+(?:is\\s+)?confirmed|successfully\\s+(?:cancelled|canceled)|shipment\\s+(?:is\\s+)?(?:cancelled|canceled)|order\\s+(?:is\\s+)?(?:cancelled|canceled)|vendor\\s+(?:has\\s+)?cancelled/i.test(commentText);
        return json({ comments, cancellation_confirmed: cancellationConfirmed });
      }
      if (action === "send_alternative_number") {
        const rawPhone = String(body.alternate_phone || "");
        let alternatePhone = rawPhone.replace(/\D/g, "");
        if (alternatePhone.startsWith("00977") && alternatePhone.length === 15) {
          alternatePhone = alternatePhone.slice(5);
        } else if (alternatePhone.startsWith("977") && alternatePhone.length === 13) {
          alternatePhone = alternatePhone.slice(3);
        }
        if (!/^9\d{9}$/.test(alternatePhone)) {
          throw new Error("Enter a valid 10-digit Nepal mobile number, optionally with +977.");
        }
        const comment = "If the customer cannot be reached on the primary contact number, please call the alternate number: +977 " + alternatePhone + ".";
        const response = await callNcmCandidates("/api/v1/comment", {
          method: "POST",
          body: JSON.stringify({ orderid: ncmId, comments: comment }),
        });
        return json({
          response,
          comment,
          message: "Alternate contact number sent to NCM as an order comment."
        });
      }
      if (action === "cancel_order" || action === "add_comment") {
        const comment = String(body.comment || "").trim();
        if (!comment) throw new Error("Comment is required");
        const response = await callNcmCandidates("/api/v1/comment", {
          method: "POST",
          body: JSON.stringify({ orderid: ncmId, comments: comment }),
        });
        if (action === "cancel_order") {
          // Preserve the prior admin workflow: mark the NCM shipment cancelled locally
          // immediately after the cancellation request is sent. This does not cancel the
          // store order itself.
          const updated = await updateOrder(order.id, {
            ncm_status: "Cancelled",
            ncm_last_sync_at: new Date().toISOString(),
          }, SERVICE_ROLE_KEY);
          return json({
            response,
            order: updated,
            cancellation_requested: true,
            cancellation_confirmed: false,
            message: "NCM cancellation requested and shipment marked Cancelled locally. If needed, an exchange can be created after editing the order."
          });
        }
        return json({ response });
      }
      if (action === "reverse_pickup") {
        const portalBase = "https://portal.nepalcanmove.com";
        const reason = String(body.reason || "").trim();
        if (!reason) throw new Error("A return reason is required before requesting customer pickup.");
        const orderDetails = await ncmJson(
          "/api/v1/order?id=" + encodeURIComponent(order.ncm_order_id),
          {},
          portalBase
        );
        const statusHistory = await ncmJson(
          "/api/v1/order/status?id=" + encodeURIComponent(order.ncm_order_id),
          {},
          portalBase
        );
        const historyRows = Array.isArray(statusHistory)
          ? statusHistory
          : Array.isArray(statusHistory?.results)
          ? statusHistory.results
          : Array.isArray(statusHistory?.data)
          ? statusHistory.data
          : Array.isArray(statusHistory?.history)
          ? statusHistory.history
          : [];
        const latestHistory = historyRows.slice().sort((a: any, b: any) =>
          new Date(a.added_time || a.addedTime || a.timestamp || 0).getTime() -
          new Date(b.added_time || b.addedTime || b.timestamp || 0).getTime()
        ).pop();
        const liveStatus = String(
          latestHistory?.status ||
          latestHistory?.event ||
          latestHistory?.status_name ||
          latestHistory?.statusName ||
          orderDetails?.last_delivery_status ||
          orderDetails?.data?.last_delivery_status ||
          orderDetails?.data?.lastDeliveryStatus ||
          ""
        ).trim();
        if (!liveStatus) {
          throw new Error("Could not verify the live NCM shipment status. Sync the shipment and try again.");
        }
        if (!/delivered/i.test(liveStatus)) {
          throw new Error("Customer reverse pickup is available only after delivery. Latest NCM status: " + liveStatus + ".");
        }

        const customerName = String(order.customer_name || "").trim();
        const customerPhone = String(order.customer_phone || "").trim();
        const pickupAddress = [
          order.shipping_address,
          [order.city, order.district, order.province, order.postal_code].filter(Boolean).join(", "),
        ].filter(Boolean).join(", ");
        if (!customerName || !customerPhone || !pickupAddress) {
          throw new Error("Customer name, phone, and complete delivery address are required to request a reverse pickup.");
        }

        const ticketMessage = [
          "CUSTOMER REVERSE PICKUP REQUEST — SURU COLLECTION",
          "Store order: " + String(order.order_number || order.id),
          "Original NCM shipment ID: " + String(order.ncm_order_id),
          "Latest NCM shipment status: " + liveStatus,
          "Customer name: " + customerName,
          "Customer phone: " + customerPhone,
          "Pickup address: " + pickupAddress,
          "Return reason: " + reason,
          "Please arrange collection of the delivered parcel from the customer address above and return it to the Suru Collection vendor/warehouse. Please confirm pickup feasibility, charges, and the reverse shipment/tracking ID. Do not treat this ticket as a confirmed pickup booking."
        ].join("\n");
        const ticket = await ncmJson("/api/v2/vendor/ticket/create", {
          method: "POST",
          body: JSON.stringify({ ticket_type: "Return", message: ticketMessage }),
        }, portalBase);
        const ticketId = ticket?.ticket_id ?? ticket?.ticketId ?? ticket?.id ??
          ticket?.data?.ticket_id ?? ticket?.data?.ticketId ?? ticket?.data?.id ?? null;
        const requestedAt = new Date().toISOString();
        let updated = null;
        let persistenceWarning = null;
        try {
          updated = await updateOrder(order.id, {
            ncm_return_ticket_id: ticketId === null ? null : String(ticketId),
            ncm_reverse_pickup_status: "ticket_submitted",
            ncm_reverse_pickup_requested_at: requestedAt,
            ncm_reverse_pickup_reason: reason,
            ncm_reverse_pickup_response: ticket,
          }, SERVICE_ROLE_KEY);
        } catch (e) {
          persistenceWarning = e instanceof Error ? e.message : String(e);
        }
        return json({
          success: true,
          action: "reverse_pickup",
          ticket,
          ticket_id: ticketId,
          live_ncm_status: liveStatus,
          order: updated,
          persistence_warning: persistenceWarning,
          message: "NCM Return support ticket submitted" +
            (ticketId !== null ? " (ticket #" + String(ticketId) + ")" : "") +
            ". This is a pickup arrangement request, not a confirmed reverse-shipment booking. Wait for NCM to confirm pickup and provide a reverse tracking ID."
        });
      }

      if (action === "return") {
        const comment = String(body.comment || "").trim();
        const ncmOrderId = Number(order.ncm_order_id);
        if (!Number.isSafeInteger(ncmOrderId) || ncmOrderId <= 0) {
          throw new Error("A valid NCM shipment ID is required before returning this order.");
        }

        // NCM only accepts a vendor return for these shipment states. Read the latest
        // history from the portal first so stale order.ncm_status values cannot trigger
        // a rejected request.
        const portalBase = "https://portal.nepalcanmove.com";
        const history = await ncmJson(
          "/api/v1/order/status?id=" + encodeURIComponent(ncmOrderId),
          {},
          portalBase
        );
        const historyRows = Array.isArray(history)
          ? history
          : Array.isArray(history?.results)
          ? history.results
          : Array.isArray(history?.data)
          ? history.data
          : Array.isArray(history?.history)
          ? history.history
          : Array.isArray(history?.data?.results)
          ? history.data.results
          : [];
        const latest = historyRows.slice().sort((a: any, b: any) =>
          new Date(a.added_time || a.addedTime || a.timestamp || 0).getTime() -
          new Date(b.added_time || b.addedTime || b.timestamp || 0).getTime()
        ).pop();
        const latestStatus = String(
          latest?.status ||
          latest?.event ||
          latest?.status_name ||
          latest?.statusName ||
          (typeof history?.status === "string" ? history.status : "") ||
          (typeof history?.data?.status === "string" ? history.data.status : "")
        ).trim();
        const normalizedStatus = latestStatus
          .toLowerCase()
          .replace(/[_-]+/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        const allowedReturnStatuses = new Set([
          "arrived",
          "pickup complete",
          "returned to warehouse",
        ]);

        if (!latestStatus) {
          throw new Error("Could not verify the latest NCM shipment status. Open NCM Status History or sync the shipment, then try the return again.");
        }
        if (!allowedReturnStatuses.has(normalizedStatus)) {
          throw new Error(
            "NCM cannot return this order yet. Latest NCM status: " +
            latestStatus +
            ". Returns are allowed only when the shipment is Arrived, Pickup Complete, or Returned to Warehouse."
          );
        }

        // Use the portal host once. The old host returns 404, and the former fallback
        // list generated the same portal URL twice for this /api/... route.
        const response = await ncmJson("/api/v2/vendor/order/return", {
          method: "POST",
          body: JSON.stringify({ pk: ncmOrderId, ...(comment ? { comment } : {}) }),
        }, portalBase);
        const deduction = Number(order.shipping_fee || 0) > 0 ? 0 : Math.max(0, Number(order.ncm_delivery_charge || 0));
        const updated = await updateOrder(order.id, { return_delivery_deduction: deduction }, SERVICE_ROLE_KEY);
        return json({ response, order: updated, return_delivery_deduction: deduction });
      }
      if (action === "exchange") {
        // NCM creates the forward/customer order and return/vendor order together.
        const response = await callNcmCandidates("/api/v2/vendor/order/exchange-create", {
          method: "POST",
          body: JSON.stringify({ pk: Number(order.ncm_order_id) }),
        });
        const findId = (v: any): number | null => {
          if (v === null || v === undefined) return null;
          if (typeof v === "number" && Number.isFinite(v)) return v;
          if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number(v);
          if (typeof v !== "object") return null;
          for (const key of ["orderid","order_id","orderId","id","pk","cust_order","ven_order"]) {
            if (v[key] !== undefined && v[key] !== v) {
              const n = findId(v[key]);
              if (n !== null) return n;
            }
          }
          return null;
        };
        const forwardId = findId(response?.cust_order ?? response?.data?.cust_order ?? response?.response?.cust_order);
        const returnId = findId(response?.ven_order ?? response?.data?.ven_order ?? response?.response?.ven_order);
        const exchangeProductName = String(body.exchange_product_name || body.exchange_product?.name || body.exchange_product?.product_name || "");
        const deduction = Number(order.shipping_fee || 0) > 0 ? 0 : Math.max(0, Number(order.ncm_delivery_charge || 0));
        const updated = await updateOrder(order.id, { exchange_delivery_deduction: deduction }, SERVICE_ROLE_KEY);
        return json({
          success: true,
          action: "exchange",
          response,
          original_ncm_order_id: Number(order.ncm_order_id),
          exchange_ncm_order_id: forwardId,
          return_ncm_order_id: returnId,
          exchange_product_name: exchangeProductName,
          order: updated,
          exchange_delivery_deduction: deduction,
          message: "NCM exchange created. Forward and return shipment IDs are extracted when NCM includes them in its response."
        });
      }
      if (action === "redirect") {
        const name = String(body.name || "").trim();
        const phone = String(body.phone || "").replace(/\D/g, "").slice(-10);
        const address = String(body.address || "").trim();
        if (!name || !/^9\d{9}$/.test(phone) || !address) {
          throw new Error("Redirect requires a valid name, Nepal phone number and address");
        }
        return json({ response: await callNcmCandidates("/api/v2/vendor/order/redirect", {
          method: "POST",
          body: JSON.stringify({ pk: Number(order.ncm_order_id), name, phone, address }),
        }) });
      }
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 400);
  }
});