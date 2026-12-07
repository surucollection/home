import React,{useState,useEffect,useRef} from "react";
import { money,supabase } from "../../lib/api.js";
import QRCode from "qrcode";
import AdminEditOrderModal from "./AdminEditOrderModal.jsx";
import {createBrandedPaymentQr} from "../../lib/brandedPaymentQr.js";

const ADMIN_INVOICE_ACTIONS_VERSION="2026.09.29.5";
const exchangeVariantColorKey=v=>v?.color==null||String(v.color).trim()===""?"__no_color__":String(v.color);

function normalizeAlternateNepalPhone(value){
  let digits=String(value||"").replace(/\D/g,"");
  if(digits.startsWith("00977")&&digits.length===15)digits=digits.slice(5);
  else if(digits.startsWith("977")&&digits.length===13)digits=digits.slice(3);
  return /^9\d{9}$/.test(digits)?digits:"";
}

export default function OrderTable({trackingUrl,rows,onStatus,onNcm,onNcmRate,onNcmSync,onCancellation,onNcmAction,onInvoice,onCancelInvoice,onCreateShipment,onManualPayment,onSelfDelivery,onReturnOrder,onEditOrder,onRefresh,branches=[],getNcmBranchName=b=>String(b?.name||b?.branch_name||b?.title||b?.branch||"").trim(),loadNcmBranches,ncmBusy=false,ncmBranchMessage="",ncmSyncMessage="",compact=false}){
  const [busy,setBusy]=useState("");
  const [editingOrder,setEditingOrder]=useState(null);
  const [exchangeOrder,setExchangeOrder]=useState(null);
  const [exchangeProducts,setExchangeProducts]=useState([]);
  const [exchangeOriginalItems,setExchangeOriginalItems]=useState([]);
  const [exchangeOriginalItemId,setExchangeOriginalItemId]=useState("");
  const [exchangeProductId,setExchangeProductId]=useState("");
  const [exchangeVariants,setExchangeVariants]=useState([]);
  const [exchangeColor,setExchangeColor]=useState("");
  const [exchangeSize,setExchangeSize]=useState("");
  const [exchangeQuantity,setExchangeQuantity]=useState(1);
  const [exchangeVariantLoading,setExchangeVariantLoading]=useState(false);
  const [exchangeVariantError,setExchangeVariantError]=useState("");
  const [exchangeLoading,setExchangeLoading]=useState(false);
  const [resultModal,setResultModal]=useState(null);
  const [paymentOrder,setPaymentOrder]=useState(null);
  const [trackingPopup,setTrackingPopup]=useState("");
  const [branchContactsOrder,setBranchContactsOrder]=useState(null);
  const [branchContactsSearch,setBranchContactsSearch]=useState("");
  const [paymentMethod,setPaymentMethod]=useState("cash");
  const [paymentReference,setPaymentReference]=useState("");
  const [paymentNote,setPaymentNote]=useState("");
  const [paymentAmount,setPaymentAmount]=useState("");
  const [paymentSaving,setPaymentSaving]=useState(false);
  const [fonepayOrder,setFonepayOrder]=useState(null);
  const [fonepayQr,setFonepayQr]=useState(null);
  const [fonepayLoading,setFonepayLoading]=useState(false);
  const [fonepayError,setFonepayError]=useState("");
  const [ncmCancelled,setNcmCancelled]=useState({});
  const [returnWindowClock,setReturnWindowClock]=useState(Date.now());
  const ncmCommentChecks=useRef({});

  useEffect(()=>{const timer=setInterval(()=>setReturnWindowClock(Date.now()),60000);return()=>clearInterval(timer)},[]);

  useEffect(()=>{
    let active=true;
    const check=async()=>{
      const candidates=(rows||[]).filter(o=>!compact&&o.order_status==="cancelled"&&o.ncm_order_id&&onNcmAction&&!ncmCommentChecks.current[o.id+":"+o.ncm_order_id]);
      if(!candidates.length)return;
      const found={};
      await Promise.all(candidates.map(async o=>{
        const checkKey=o.id+":"+o.ncm_order_id;
        try{
          const data=await onNcmAction(o,"comments",{silent:true});
          const collectText=value=>{
            if(value===null||value===undefined)return "";
            if(typeof value==="string"||typeof value==="number"||typeof value==="boolean")return String(value);
            if(Array.isArray(value))return value.map(collectText).join(" ");
            if(typeof value==="object")return Object.entries(value).map(([k,v])=>k+" "+collectText(v)).join(" ");
            return "";
          };
          const text=collectText(data).toLowerCase();
          const completedCancel=/(\bcancelled\b|\bcanceled\b|cancellation\\s+(?:is\\s+)?confirmed|successfully\\s+(?:cancelled|canceled)|shipment\\s+(?:is\\s+)?(?:cancelled|canceled)|order\\s+(?:is\\s+)?(?:cancelled|canceled)|vendor\\s+(?:has\\s+)?cancelled)/i.test(text);
          if(completedCancel)found[o.id]=String(o.ncm_order_id);
          ncmCommentChecks.current[checkKey]=true;
        }catch{
          delete ncmCommentChecks.current[checkKey];
        }
      }));
      if(active&&Object.keys(found).length)setNcmCancelled(prev=>({...prev,...found}));
    };
    check();
    return()=>{active=false};
  },[rows,compact,onNcmAction,ncmCancelled]);

  const isNcmCancelled=o=>ncmCancelled[o.id]===String(o.ncm_order_id)||/(cancelled|canceled)/i.test(String(o.ncm_status||"").trim());
  const exchangeColorOptions=[...new Set(exchangeVariants.map(exchangeVariantColorKey))].sort((a,b)=>a.localeCompare(b));
  const exchangeColorVariants=exchangeVariants.filter(v=>exchangeVariantColorKey(v)===exchangeColor);
  const exchangeSizeOptions=[...new Set(exchangeColorVariants.map(v=>String(v.size||"").trim()).filter(Boolean))].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true,sensitivity:"base"}));
  const selectedExchangeVariant=exchangeColor&&exchangeSize?exchangeColorVariants.find(v=>String(v.size||"").trim()===exchangeSize):null;
  const selectedExchangeStock=Number(selectedExchangeVariant?.stock||0);
  const exchangeVariantInStock=!!selectedExchangeVariant&&selectedExchangeStock>=exchangeQuantity;

  const codAdvancePaid=o=>String(o.payment_method||"").toLowerCase()==="cod"&&Number(o.cod_advance_required||0)>0&&Number(o.cod_advance_paid||0)>=Number(o.cod_advance_required||0);
  const isDeliveredNcmCod=o=>String(o.payment_method||"").toLowerCase()==="cod"&&!!o.ncm_order_id&&(String(o.ncm_status||"").toLowerCase().replace(/[_-]+/g," ").includes("deliver")||String(o.order_status||"").toLowerCase()==="delivered");
  const ncmCodCollected=o=>Math.max(0,Number(o.total||0)-Number(o.cod_advance_paid||0)-Number(o.manual_payment_amount||0));
  const manualPaymentDue=o=>isDeliveredNcmCod(o)||String(o.payment_status||"").toLowerCase()==="paid"?0:Math.max(0,Number(o.total||0)-(String(o.payment_method||"").toLowerCase()==="cod"?Number(o.cod_advance_paid||0):0)-Number(o.manual_payment_amount||0));
  const canReturnOrder=o=>{
    if(String(o?.order_status||"").toLowerCase()!=="delivered")return false;
    const deliveredAt=o?.delivered_at?new Date(o.delivered_at).getTime():NaN;
    // Hide the return action if the delivery timestamp is missing or the 48-hour window has elapsed.
    return Number.isFinite(deliveredAt)&&deliveredAt>0&&returnWindowClock<deliveredAt+48*60*60*1000;
  };
  const allowedOrderStatuses=o=>{
    const current=String(o.order_status||"").toLowerCase();
    if(current==="delivered")return ["delivered"];
    if(current==="returned")return ["returned"];
    if(current==="cancelled")return ["cancelled"];
    // Admin-created orders are managed manually; website COD advance rules must not
    // prevent staff from confirming or processing an unpaid order they created.
    const source=String(o.order_source||"").toLowerCase();
    const adminCreated=(!!source&&source!=="website")||o.created_by_admin===true;
    return (adminCreated||codAdvancePaid(o)||o.payment_status==="paid"||o.delivery_method==="self_delivery")
      ?["pending","confirmed","processing","packed","shipped","delivered","cancelled"]
      :["pending","cancelled"];
  };
  const prettyLabel=k=>String(k||"").replace(/_/g," ").replace(/([a-z])([A-Z])/g,"$1 $2").replace(/\b\w/g,x=>x.toUpperCase());
  const formatNcmTimestamp=value=>{
    if(value===null||value===undefined||value==="")return "—";
    const date=new Date(value);
    if(!Number.isFinite(date.getTime()))return String(value);
    try{
      const formatted=new Intl.DateTimeFormat("en-GB",{
        timeZone:"Asia/Kathmandu",day:"2-digit",month:"short",year:"numeric",
        hour:"numeric",minute:"2-digit",hour12:true
      }).format(date);
      return formatted.replace(/,/,",") + " NPT";
    }catch{return String(value);}
  };
  const fullShippingAddress=o=>[o?.shipping_address,[o?.city,o?.district,o?.province].filter(Boolean).join(", "),o?.postal_code? "Postal code: "+o.postal_code:""].filter(Boolean).join("\n");
  const displayValue=v=>{
    if(v===null||v===undefined||v==="")return "—";
    if(typeof v==="boolean")return v?"Yes":"No";
    if(typeof v==="object")return JSON.stringify(v);
    return String(v);
  };

  const openResult=(action,value,o)=>{
    setResultModal({action,value,order:o});
  };

  const runNcm=async(o,action,extraPayload={})=>{
    if(!onNcmAction)return;
    const currentStatus=String(o.ncm_status||"").toLowerCase().replace(/[_-]+/g," ").trim();
    const storeStatus=String(o.order_status||"").toLowerCase().replace(/[_-]+/g," ").trim();
    const shipmentDelivered=currentStatus.includes("deliver")||storeStatus==="delivered";
    const redirectStatuses=["arrived","pickup complete","returned to warehouse"];
    const redirectEligible=redirectStatuses.some(s=>currentStatus.includes(s));
    if(action==="exchange"&&!shipmentDelivered){
      setResultModal({action:"error",value:{message:"NCM exchange can only be created after the shipment is delivered."},order:o});
      return;
    }
    if(action==="redirect"&&!redirectEligible){
      setResultModal({action:"error",value:{message:"NCM redirect is available only when the shipment status is Arrived, Pickup Complete, or Returned to Warehouse."},order:o});
      return;
    }
    const key=o.id+":"+action;
    if(action==="return"&&(shipmentDelivered||!redirectEligible)){
      setResultModal({action:"error",value:{message:"Vendor Return is available only before customer delivery, when NCM status is Arrived, Pickup Complete, or Returned to Warehouse. For an already delivered order, use Request Customer Reverse Pickup."},order:o});
      return;
    }
    if(action==="reverse_pickup"&&!shipmentDelivered){
      setResultModal({action:"error",value:{message:"Customer Reverse Pickup is available only after the NCM shipment is delivered."},order:o});
      return;
    }
    if(["return","exchange"].includes(action)&&!confirm(action==="return"?"Request NCM vendor return for this shipment?":"Create an NCM exchange through Nepal Can Move?"))return;
    const payload={...extraPayload};

    if(action==="add_comment"){
      payload.comment=prompt("Enter NCM comment:","")||"";
      if(!payload.comment.trim())return;
    }
    if(action==="send_alternative_number"){
      const entered=prompt("Enter the customer's alternate Nepal mobile number:");
      if(entered===null)return;
      const alternatePhone=normalizeAlternateNepalPhone(entered);
      if(!alternatePhone){
        setResultModal({action:"error",value:{message:"Enter a valid 10-digit Nepal mobile number, optionally with +977."},order:o});
        return;
      }
      payload.alternate_phone=alternatePhone;
    }
    if(action==="cancel_order"){
      const ncmOrderId=o.ncm_order_id||"—";
      payload.comment="Please cancel my NCM shipment order ID #"+ncmOrderId+" for customer order #"+(o.order_number||o.id)+" and kindly confirm once cancelled.";
    }
    if(action==="return")payload.comment=prompt("Vendor return comment (optional):","")||"";
    if(action==="reverse_pickup"){
      payload.reason=prompt("Why is the customer returning this delivered product?","");
      if(payload.reason===null)return;
      payload.reason=payload.reason.trim();
      if(!payload.reason){alert("Please enter a return reason.");return;}
      if(!confirm("Submit an NCM Return support ticket requesting pickup from the customer's address? NCM must confirm the pickup and provide a reverse tracking ID."))return;
    }
    if(action==="redirect"){
      payload.name=prompt("New recipient name:",o.customer_name||"")||"";
      payload.phone=prompt("New recipient phone:",o.customer_phone||"")||"";
      payload.address=prompt("New delivery address:",o.shipping_address||"")||"";
      if(!payload.name.trim()||!payload.phone.trim()||!payload.address.trim())return;
    }

    setBusy(key);
    try{
      const data=await onNcmAction(o,action,payload);
      if(data?.error)throw new Error(data.error);
      let inventoryMessage="";
      if(action==="exchange"){
        const {data:inventoryData,error:inventoryError}=await supabase.rpc("create_exchange_inventory",{
          p_order_id:o.id,
          p_original_order_item_id:payload.original_order_item_id,
          p_exchange_product_id:payload.exchange_product_id,
          p_exchange_size_id:payload.exchange_size_id
        });
        if(inventoryError)throw new Error("NCM exchange forward shipment #"+(data?.exchange_ncm_order_id||"created; ID not returned")+" was created, but inventory reservation failed: "+inventoryError.message+". Check NCM before retrying to avoid a duplicate shipment.");
        if(!inventoryData?.success)throw new Error("NCM exchange shipment was created, but the selected inventory variant was not reserved. Check NCM before retrying to avoid a duplicate shipment.");
        const {data:rr}=await supabase.from("order_exchanges").select("id").eq("order_id",o.id).maybeSingle();
        if(rr?.id){
          const exchangePackage=[payload.exchange_product_name||"Exchange product",payload.exchange_variant_label||""].filter(Boolean).join(" — ");
          const {error:saveErr}=await supabase.from("order_exchanges").update({
            original_ncm_order_id:data?.original_ncm_order_id||o.ncm_order_id||null,
            exchange_ncm_order_id:data?.exchange_ncm_order_id||null,
            return_ncm_order_id:data?.return_ncm_order_id||null,
            exchange_ncm_status:"created",
            return_ncm_status:"created",
            exchange_package:exchangePackage
          }).eq("id",rr.id);
          if(saveErr)throw new Error("Inventory reserved but NCM tracking IDs could not be saved: "+saveErr.message);
        }
        inventoryMessage=" NCM exchange created. Forward ID: "+(data?.exchange_ncm_order_id||"not returned")+". Return ID: "+(data?.return_ncm_order_id||"not returned")+". Variant: "+(payload.exchange_variant_label||"selected")+". Stock deducted: "+inventoryData.quantity+" unit(s).";
      }
      const value=data?.ncm||data?.history||data?.comments||data?.response||data;
      if(["details","status_history","comments"].includes(action))openResult(action,value,o);
      else {setResultModal({action,value:{message:action==="cancel_order"?(data?.message||"Cancellation requested. Sync the NCM status after cancellation is confirmed."):action==="send_alternative_number"?(data?.message||"Alternate contact number sent to NCM as an order comment."):action==="reverse_pickup"?(data?.message||"NCM reverse-pickup request submitted. Wait for NCM to confirm the pickup and provide a reverse tracking ID."):"Action completed successfully."+inventoryMessage},order:o});if(action==="exchange")onRefresh?.();}
    }catch(e){
      setResultModal({action:"error",value:{message:e?.message||"Request failed."},order:o});
    }finally{
      setBusy("");
    }
  };

  const requestOrderReturn=async o=>{
    if(!onReturnOrder)return;
    const reason=prompt("Reason for marking delivered order #"+(o.order_number||o.id)+" as returned:","");
    if(reason===null)return;
    if(!reason.trim()){alert("Please enter a reason for the return.");return;}
    if(!confirm("Mark delivered order #"+(o.order_number||o.id)+" as returned? This does not automatically refund payment or restore inventory."))return;
    const key=o.id+":return";
    setBusy(key);
    try{await onReturnOrder(o,reason.trim());}finally{setBusy("");}
  };

  const generateCodAdvanceQr=async o=>{
    if(!o?.id||fonepayLoading)return;
    setFonepayOrder(o);setFonepayQr(null);setFonepayError("");setFonepayLoading(true);
    try{
      const {data,error}=await supabase.functions.invoke("fonepay-payment",{body:{action:"create",orderId:o.id,purpose:"cod_advance"}});
      if(error)throw error;
      if(data?.error)throw new Error(data.error);
      if(data?.alreadyPaid)throw new Error("This COD advance has already been confirmed as paid.");
      if(data?.expired)throw new Error("This payment request has expired. Try generating a new QR.");
      const payload=String(data?.qrString||data?.qrMessage||"").trim();
      if(!payload)throw new Error("Fonepay did not return a QR payload.");
      const qrImage=await QRCode.toDataURL(payload,{width:360,margin:2,errorCorrectionLevel:"M"});
      setFonepayQr({...data,qrImage,purpose:"cod_advance"});
    }catch(e){setFonepayError(e?.message||"Unable to generate Fonepay QR.");}
    finally{setFonepayLoading(false);}
  };
  const shareCodAdvanceQr=async()=>{
    if(!fonepayQr?.qrImage||!fonepayOrder||fonepayLoading)return;
    setFonepayLoading(true);setFonepayError("");
    try{
      const amountValue=Math.max(0,Number(fonepayQr.amount||0));
      const brandedImage=await createBrandedPaymentQr({
        qrImage:fonepayQr.qrImage,
        orderNumber:fonepayOrder.order_number,
        reference:fonepayQr.reference,
        amount:money(amountValue),
        purpose:"COD delivery advance"
      });
      const base64=brandedImage.split(",")[1];
      const bytes=Uint8Array.from(atob(base64),x=>x.charCodeAt(0));
      const file=new File([bytes],`Suru-Payment-${fonepayOrder.order_number||"order"}.png`,{type:"image/png"});
      if(navigator.share&&(!navigator.canShare||navigator.canShare({files:[file]}))){
        await navigator.share({title:"Suru Collection payment QR",files:[file]});
      }else{
        const link=document.createElement("a");
        link.href=brandedImage;
        link.download=`Suru-Payment-${fonepayOrder.order_number||"order"}.png`;
        document.body.appendChild(link);link.click();link.remove();
        setFonepayError("Branded QR image saved. Attach the image directly in your message to the customer.");
      }
    }catch(e){
      if(e?.name!=="AbortError")setFonepayError(e?.message||"Unable to prepare or share the branded QR image.");
    }finally{setFonepayLoading(false);}
  };

  const checkCodAdvancePayment=async()=>{
    if(!fonepayOrder?.id||fonepayLoading)return;
    setFonepayLoading(true);setFonepayError("");
    try{
      const {data,error}=await supabase.functions.invoke("fonepay-payment",{body:{action:"status",orderId:fonepayOrder.id,purpose:"cod_advance"}});
      if(error)throw error;
      if(data?.error)throw new Error(data.error);
      setFonepayError(data?.verified?"Fonepay has verified this payment. Refresh the order list to see the updated balance.":`Payment status: ${data?.paymentStatus||"pending"}. The advance remains unpaid until Fonepay confirms success.`);
    }catch(e){setFonepayError(e?.message||"Unable to check Fonepay payment.");}
    finally{setFonepayLoading(false);}
  };

  const submitManualPayment=async()=>{
    if(!paymentOrder||!onManualPayment)return;
    setPaymentSaving(true);
    try{
      const amount=Number(paymentAmount);
      if(!Number.isFinite(amount)||amount<=0){alert("Enter a payment amount greater than zero.");return;}
      if(amount>manualPaymentDue(paymentOrder)){alert("Payment amount cannot exceed the outstanding balance.");return;}
      const ok=await onManualPayment(paymentOrder,{method:paymentMethod,reference:paymentReference.trim(),note:paymentNote.trim(),amount});
      if(ok){setPaymentOrder(null);setPaymentReference("");setPaymentNote("");setPaymentAmount("");}
    }finally{setPaymentSaving(false);}
  };

  const actionOptions=[
    ["","Select action"],
    ["details","NCM Order Details"],
    ["status_history","Status History"],
    ["comments","View Comments"],
    ["add_comment","Add Comment"],
    ["send_alternative_number","Send Alternative Number"],
    ["cancel_order","Cancel NCM Order"],
    ["return","Vendor Return (eligible NCM statuses)"],
    ["reverse_pickup","Request Customer Reverse Pickup"],
    ["redirect","Redirect Shipment"],
    ["branch_contacts","NCM Branch Contacts"]
  ];

  const renderModalBody=()=>{
    if(!resultModal)return null;
    const {action,value,order}=resultModal;
    if(action==="error"){
      return <div className="ncm-result-error">{displayValue(value?.message)}</div>;
    }

    if(action==="details"){
      const data=value&&typeof value==="object"?value:{};
      const preferred=["orderid","trackid","trackingid","cod_charge","delivery_charge","last_delivery_status","payment_status","vendor_return","active","delivered_date","destination_branch_name","destination_branch_phone"];
      const keys=[...preferred.filter(k=>Object.prototype.hasOwnProperty.call(data,k)),...Object.keys(data).filter(k=>!preferred.includes(k))];
      return <div className="ncm-detail-grid">{keys.map(k=><div className="ncm-detail-item" key={k}><span>{prettyLabel(k)}</span><strong>{displayValue(data[k])}</strong></div>)}</div>;
    }

    if(action==="status_history"){
      const list=Array.isArray(value)?value:(Array.isArray(value?.results)?value.results:Array.isArray(value?.data)?value.data:Array.isArray(value?.history)?value.history:[]);
      if(!list.length)return <div className="ncm-empty">No status history found.</div>;
      return <div className="ncm-history-list">{list.map((item,i)=><div className="ncm-history-item" key={i}><div className="ncm-history-status">{displayValue(item.status||item.event||item.last_delivery_status)}</div><div className="ncm-history-meta">{formatNcmTimestamp(item.added_time||item.addedTime||item.timestamp||item.created_at||"")} {item.comment&&" • "+item.comment}</div></div>)}</div>;
    }

    if(action==="comments"){
      const list=Array.isArray(value)?value:(Array.isArray(value?.results)?value.results:Array.isArray(value?.data)?value.data:Array.isArray(value?.comments)?value.comments:[]);
      if(!list.length)return <div className="ncm-empty">No comments found.</div>;
      return <div className="ncm-comments-list">{list.map((item,i)=><div className="ncm-comment-item" key={i}><div>{displayValue(item.comments||item.comment||item.text||item.message)}</div><small>{formatNcmTimestamp(item.added_time||item.created_at||item.timestamp||"")}</small></div>)}</div>;
    }

    return <div className="ncm-success">{displayValue(value?.message||"NCM action completed successfully.")}</div>;
  };

  return (
    <>
      <div className="table-wrap">
        <table className="admin-orders-table" style={{width:"100%",minWidth:compact?"620px":"790px",tableLayout:"fixed"}}>
          <colgroup>
            <col style={{width:"95px"}}/><col style={{width:"105px"}}/><col style={{width:"65px"}}/><col style={{width:"90px"}}/><col style={{width:"75px"}}/>
            {!compact&&<><col style={{width:"85px"}}/><col style={{width:"210px"}}/></>}
          </colgroup>
          <thead>
            <tr>
              <th>Order</th><th>Customer</th><th>Total</th><th>Status</th><th>Date</th>
              {!compact&&<><th>NCM Status</th><th>Actions</th></>}
            </tr>
          </thead>
          <tbody>
            {rows.map(o=>(
              <tr key={o.id}>
                <td>{onEditOrder&&["pending","confirmed","processing","packed","shipped","delivered"].includes(String(o.order_status||"").toLowerCase())?<button type="button" className="order-number-link" onClick={()=>setEditingOrder(o)} style={{background:"none",border:0,padding:0,color:"var(--brand,#7b173c)",textDecoration:"underline",textUnderlineOffset:3,cursor:"pointer",font:"inherit",fontWeight:700,textAlign:"left"}}><b>{o.order_number}</b></button>:<b>{o.order_number}</b>}{o.order_source&&o.order_source!=="website"&&<small style={{display:"block",marginTop:3,fontWeight:700}}>Source: {prettyLabel(o.order_source)}</small>}</td>
                <td className="order-customer-cell"><span>{o.customer_name}</span><small>{o.customer_phone}</small></td>
                <td className="order-total-cell"><span>{money(o.total)}</span>{(Number(o.manual_payment_amount||0)>0||Number(o.cod_advance_paid||0)>0)&&<small style={{display:"block",whiteSpace:"normal",overflowWrap:"anywhere"}}>Received: {money(Math.max(0,Number(o.manual_payment_amount||0))+Math.max(0,Number(o.cod_advance_paid||0)))}<br/>Balance: {money(Math.max(0,Number(o.total||0)-Math.max(0,Number(o.manual_payment_amount||0))-Math.max(0,Number(o.cod_advance_paid||0))))}</small>}{o.payment_method==="cod"&&<small>{(Number(o.cod_advance_required||0)>0||Number(o.cod_advance_paid||0)>0)&&<>Advance: {money(o.cod_advance_paid||0)} / {money(o.cod_advance_required||0)}<br/></>}COD Due: {money(Math.max(0,Number(o.total||0)-Math.max(0,Number(o.manual_payment_amount||0))-Math.max(0,Number(o.cod_advance_paid||0))) )}</small>}</td>
                <td>
                  {onStatus?<div style={{display:"flex",flexDirection:"column",gap:6,alignItems:"flex-start"}}>
                    <select value={o.order_status||"pending"} onChange={async e=>{const next=e.target.value;if(next==="exchange"){setExchangeOrder(o);setExchangeProductId("");setExchangeProducts([]);setExchangeOriginalItems([]);setExchangeOriginalItemId("");setExchangeVariants([]);setExchangeColor("");setExchangeSize("");setExchangeQuantity(1);setExchangeVariantError("");setExchangeVariantLoading(false);setExchangeLoading(true);try{const [productsResult,itemsResult]=await Promise.all([supabase.from("products").select("*").eq("is_active",true).order("name"),supabase.from("order_items").select("id,quantity,product_id,product_name,product_code,size,color,is_preorder").eq("order_id",o.id).eq("is_preorder",false)]);if(productsResult.error)throw productsResult.error;if(itemsResult.error)throw itemsResult.error;const stockedItems=(itemsResult.data||[]).filter(item=>item.product_id);if(!stockedItems.length)throw new Error("No stocked product items were found in this order.");setExchangeOriginalItems(stockedItems);if(stockedItems.length===1){setExchangeOriginalItemId(stockedItems[0].id);setExchangeQuantity(Math.max(1,Number(stockedItems[0].quantity)||1));}setExchangeProducts(productsResult.data||[]);}catch(err){setResultModal({action:"error",value:{message:"Unable to prepare exchange: "+(err?.message||"Unknown error")},order:o});setExchangeOrder(null);}finally{setExchangeLoading(false);}return;}if(next==="receive_exchange_return"){const condition=prompt("Returned item condition: enter sellable, damaged, or used","sellable");if(condition===null)return;const normalized=condition.trim().toLowerCase();if(!["sellable","damaged","used"].includes(normalized)){alert("Enter sellable, damaged, or used.");return;}if(!confirm("Confirm physical receipt of the returned item for order "+(o.order_number||o.id)+"?"+(normalized==="sellable"?" Sellable stock will be restored.":" The item will be recorded but not added to sellable stock.")))return;setBusy(o.id+":receive_return");try{const {data,error}=await supabase.rpc("receive_exchange_return",{p_order_id:o.id,p_condition:normalized});if(error)throw error;if(data?.success){setResultModal({action:"inventory",value:{message:"Return recorded. "+(data.stock_restored?"Original product stock restored by "+data.quantity+" unit(s).":"No sellable stock added because condition is "+normalized+"." )},order:o});onRefresh?.();}}catch(err){setResultModal({action:"error",value:{message:err?.message||"Could not record returned item."},order:o});}finally{setBusy("");}return;}onStatus(o.id,next);}}>{allowedOrderStatuses(o).map(s=><option key={s} value={s}>{s}</option>)}{String(o.order_status||"").toLowerCase()==="delivered"&&o.ncm_order_id&&<><option value="exchange">Exchange (NCM Exchange)</option><option value="receive_exchange_return">Receive Exchange Return</option></>}</select>
                    
                    {o.cancellation_status==="requested"&&<div className="cancellation-review"><small>Cancellation request{o.cancellation_reason?": "+o.cancellation_reason:""}</small><div style={{display:"flex",gap:6,flexWrap:"wrap",marginTop:6}}>{onCancellation&&<><button className="secondary" onClick={()=>onCancellation(o,"accept_cancellation")}>Accept</button><button className="danger" onClick={()=>onCancellation(o,"reject_cancellation")}>Reject</button></>}</div></div>}
                    {o.cancellation_status==="rejected"&&<small>Cancellation request rejected</small>}
                    <div className={"order-action-row order-action-row-track"+(o.exchange_details?" order-action-row-track-exchange":"")}><button className="secondary" type="button" style={o.exchange_details?{width:"100%",maxWidth:"100%",minWidth:0,boxSizing:"border-box",whiteSpace:"normal",overflowWrap:"normal",wordBreak:"normal",textAlign:"center",padding:"6px 3px",fontSize:11,lineHeight:1.15}:undefined} disabled={!o.order_number} onClick={async()=>{const link="https://suru.com.np/track/"+encodeURIComponent(o.order_number);let items=Array.isArray(o.order_items)?o.order_items:(Array.isArray(o.items)?o.items:[]);if(!items.length&&o.id){try{const result=await supabase.from("order_items").select("product_name,product_code,size,color,quantity").eq("order_id",o.id);if(!result.error&&Array.isArray(result.data))items=result.data}catch{}}const lines=["SURU COLLECTION — ORDER DETAILS","", "Order: "+(o.order_number||"—"),"Customer: "+(o.customer_name||"—"),fullShippingAddress(o)?"Delivery address:\n"+fullShippingAddress(o):null,"", "Items:",...(items.length?items.map((item,i)=>`${i+1}. ${item.product_name||item.name||"Item"}${item.product_code?" ("+item.product_code+")":""}${item.size?" · Size: "+item.size:""}${item.color?" · Color: "+item.color:""}${item.quantity?" · Qty: "+item.quantity:""}`):["Please check the order details in the admin panel."]),"", "Order total: "+money(o.total),...(String(o.payment_method||"").toLowerCase()==="cod"?["Advance paid: "+money(o.cod_advance_paid||0),"Remaining COD due on delivery: "+money(Math.max(0,Number(o.total||0)-Number(o.cod_advance_paid||0)-Number(o.manual_payment_amount||0)))]:[]),"Order status: "+prettyLabel(o.order_status||"pending"),"Payment: "+prettyLabel(o.payment_status||"pending")+(o.payment_method?" · "+prettyLabel(o.payment_method):""),"", "Track order:",link,"","Thank you for shopping with Suru Collection!"];const message=lines.filter(v=>v!==null).join("\n");try{await navigator.clipboard.writeText(message);alert("Order details text copied. Paste it into any chat or message.")}catch{const input=document.createElement("textarea");input.value=message;input.style.position="fixed";input.style.opacity="0";document.body.appendChild(input);input.select();let copied=false;try{copied=document.execCommand("copy")}catch{}input.remove();if(copied)alert("Order details text copied. Paste it into any chat or message.");else prompt("Copy order details text:",message)}}}>Copy Order Details</button>{o.exchange_details&&<label style={{display:"block",clear:"both",width:"100%",boxSizing:"border-box",fontSize:11,marginTop:6,marginBottom:4}}>Exchange status<select aria-label="Exchange shipment status from NCM" value={String(o.exchange_details.exchange_ncm_status||"created").trim()} disabled style={{display:"block",width:"100%",maxWidth:"100%",boxSizing:"border-box",marginTop:3,fontSize:11}}>{[...new Set(["created","pending","processing","shipped","in_transit","arrived","delivered","returned","cancelled",String(o.exchange_details.exchange_ncm_status||"created").trim()])].map(s=><option key={s} value={s}>{s.replace(/_/g," ")}</option>)}</select></label>}</div>
                  </div>:o.order_status||"—"}</td>
                <td className="order-date-cell"><span className="order-date-day">{new Date(o.created_at).toLocaleDateString()}</span><span className="order-date-time">{new Date(o.created_at).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})}</span></td>
                {!compact&&<>
                  <td className="ncm-status-cell">
                    {o.ncm_order_id&&!isNcmCancelled(o)?<small>NCM #{o.ncm_order_id}<br/>{o.ncm_status||"created"}{o.ncm_destination_branch&&<><br/>Destination: {o.ncm_destination_branch}</>}</small>:isNcmCancelled(o)?<small>NCM shipment cancelled</small>:<small>—</small>}{o.ncm_return_order_id&&<small style={{display:"block",marginTop:6,paddingTop:6,borderTop:"1px solid var(--line,#eadfe3)"}}><b>Customer Return</b><br/>NCM Return: #{o.ncm_return_order_id}<br/>Tracking: {o.ncm_return_tracking_id||"Awaiting tracking"}<br/>Status: {o.ncm_return_status||"Created"}</small>}{o.exchange_details&&<small style={{display:"block",marginTop:6,paddingTop:6,borderTop:"1px solid var(--line,#eadfe3)"}}><b>Exchange</b><br/>NCM Order: {o.exchange_details.exchange_ncm_order_id?"#"+o.exchange_details.exchange_ncm_order_id:"Pending"}<br/>Tracking: {o.exchange_details.exchange_ncm_tracking_id||"—"}<br/>Status: {o.exchange_details.exchange_ncm_status||"Created"}{o.exchange_details.return_ncm_order_id&&<><br/>Return NCM: #{o.exchange_details.return_ncm_order_id}<br/>Return Tracking: {o.exchange_details.return_ncm_tracking_id||"—"}</>}</small>}
                  </td>
                  <td className="order-actions-cell">
                    <div className="order-action-rows">
                      <div className="order-action-row order-action-row-primary">
                        {o.ncm_order_id&&!isNcmCancelled(o)&&onNcmSync&&<button className="secondary" disabled={!!busy} onClick={()=>onNcmSync(o)}>Sync</button>}
                        {o.order_number&&o.ncm_order_id&&!isNcmCancelled(o)&&<button className="secondary" disabled={!!busy} onClick={()=>setTrackingPopup(String(o.order_number))}>Track</button>}
                        {o.ncm_order_id&&!isNcmCancelled(o)&&onNcmAction&&<select className="ncm-action-select" value="" disabled={!!busy} onChange={e=>{const a=e.target.value;if(a==="branch_contacts"){setBranchContactsOrder(o);setBranchContactsSearch("");if(!branches.length&&loadNcmBranches)loadNcmBranches()}else if(a)runNcm(o,a)}}><option value="" disabled>Select Action</option>{actionOptions.map(([v,l])=>{const s=String(o.ncm_status||"").toLowerCase().replace(/[_-]+/g," ").trim();const store=String(o.order_status||"").toLowerCase().replace(/[_-]+/g," ").trim();const delivered=s.includes("deliver")||store==="delivered";const redirectEligible=["arrived","pickup complete","returned to warehouse"].some(x=>s.includes(x));const exchangeBlocked=(v==="exchange"||v==="exchange")&&!delivered;const returnBlocked=v==="return"&&(delivered||!redirectEligible);const reversePickupBlocked=v==="reverse_pickup"&&!delivered;const redirectBlocked=v==="redirect"&&!redirectEligible;return <option key={v} value={v} disabled={exchangeBlocked||returnBlocked||reversePickupBlocked||redirectBlocked}>{exchangeBlocked?"Exchange (available after delivery)":returnBlocked?"Vendor Return (Arrived/Pickup Complete/Returned to Warehouse only)":reversePickupBlocked?"Customer Reverse Pickup (after delivery only)":redirectBlocked?"Redirect Shipment (before delivery only)":l}</option>})}</select>}{String(o.order_status||"").toLowerCase()!=="delivered"&&(!o.ncm_order_id||isNcmCancelled(o))&&(onCreateShipment||onNcm)&&<button className="secondary" disabled={!!busy} onClick={()=>onCreateShipment?onCreateShipment(o):onNcm(o)}>Create shipment</button>}{String(o.order_status||"").toLowerCase()!=="delivered"&&(!o.ncm_order_id||isNcmCancelled(o))}{(!o.ncm_order_id||isNcmCancelled(o))&&o.order_status!=="delivered"&&!["cancelled","returned"].includes(String(o.order_status||"").toLowerCase())&&<button className="secondary" disabled={!!busy||!!onSelfDelivery===false} onClick={async()=>{const note=prompt("Optional delivery note (e.g. self-delivery / nearby customer):","");if(note===null)return;if(!confirm("Mark order #"+(o.order_number||o.id)+" as delivered without NCM?"))return;setBusy(o.id+":self_delivery");try{await onSelfDelivery?.(o,note.trim());}finally{setBusy("")}}}>{busy===o.id+":self_delivery"?"Saving…":"Mark Delivered (Direct)"}</button>}
                      </div>
                      <div className="order-action-row order-action-row-invoice">
                        {(o.invoice_number||o.invoice_data)&&<>{String(o.invoice_status||"active").toLowerCase()!=="cancelled"&&<>{o.invoice_data&&<button className="secondary" disabled={!!busy} onClick={()=>onInvoice&&onInvoice(o)}>View Invoice</button>}{onCancelInvoice&&<button className="danger" disabled={!!busy} onClick={()=>onCancelInvoice(o)}>Cancel Invoice</button>}</>}{String(o.invoice_status||"active").toLowerCase()==="cancelled"&&<><small style={{color:"#9b2c2c",fontWeight:700}}>Invoice cancelled</small>{onInvoice&&["confirmed","processing","packed","shipped","delivered"].includes(String(o.order_status||"").toLowerCase())&&<button className="secondary" disabled={!!busy} onClick={()=>onInvoice(o)}>Create New Invoice</button>}</>}</>}{onInvoice&&["confirmed","processing","packed","shipped","delivered"].includes(String(o.order_status||"").toLowerCase())&&!o.invoice_number&&!o.invoice_data&&<button className="secondary" disabled={!!busy} onClick={()=>onInvoice(o)}>Generate Invoice</button>}
                      </div>
                      <div className={"order-action-row order-action-row-payment"+(o.delivery_method==="self_delivery"?" order-action-row-payment-self-delivery":"")}>
                        
                        
                        
                        
                        {String(o.payment_method||"").toLowerCase()==="cod"&&Number(o.cod_advance_required||0)>Number(o.cod_advance_paid||0)&&manualPaymentDue(o)>0&&!["cancelled","returned","delivered"].includes(String(o.order_status||"").toLowerCase())&&!String(o.ncm_status||"").toLowerCase().replace(/[_-]+/g," ").includes("deliver")&&<button className="secondary" disabled={!!busy||fonepayLoading} onClick={()=>generateCodAdvanceQr(o)}>Generate Fonepay QR</button>}<button className="secondary" disabled={!!busy} onClick={()=>{setPaymentOrder(o);setPaymentMethod(["cash","bank_transfer_static_qr"].includes(o.manual_payment_method)?o.manual_payment_method:"cash");setPaymentReference(o.manual_payment_reference||"");setPaymentNote(o.manual_payment_note||"");setPaymentAmount(String(manualPaymentDue(o)))}}>Payments</button>
                        {o.delivery_method==="self_delivery"&&<div className="order-payment-meta"><small className="order-payment-status">Delivered directly{o.delivered_at?" · "+new Date(o.delivered_at).toLocaleDateString():""}</small>{o.delivery_note&&<small className="order-payment-note">Note: {o.delivery_note}</small>}</div>}
                        {o.returned_at&&<small className="order-payment-status order-payment-status-warning">Returned · {new Date(o.returned_at).toLocaleDateString()}</small>}
                        {o.return_reason&&<small>Return reason: {o.return_reason}</small>}
                      </div>


                      
                    </div>
                  </td>             </>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <AdminEditOrderModal order={editingOrder} readOnly={String(editingOrder?.order_status||"").toLowerCase()==="delivered"} onClose={()=>setEditingOrder(null)} onSave={onEditOrder} onUpdated={onRefresh}/>
      {trackingPopup&&<div className="modal-backdrop" onClick={e=>{if(e.target===e.currentTarget)setTrackingPopup("")}}><div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="site-track-title" style={{width:"min(1100px, calc(100vw - 24px))",maxWidth:1100,height:"min(82vh, 850px)",display:"flex",flexDirection:"column"}}><div className="page-title"><div><h2 id="site-track-title">Track Order</h2><p>Suru Collection order tracking</p></div><button className="secondary" type="button" onClick={()=>setTrackingPopup("")}>Close</button></div><div style={{padding:"8px 0"}}><strong>Order: </strong><code>{trackingPopup}</code></div><iframe title="Suru Collection order tracking" src={"https://suru.com.np/track/"+encodeURIComponent(trackingPopup)} style={{width:"100%",flex:1,minHeight:0,border:0,borderRadius:8}} referrerPolicy="no-referrer"/></div></div>}
      {fonepayOrder&&<div className="modal-backdrop" onClick={e=>{if(e.target===e.currentTarget&&!fonepayLoading)setFonepayOrder(null)}}><div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="cod-fonepay-title"><div className="page-title"><div><h2 id="cod-fonepay-title">COD Advance — Fonepay</h2><p>Order {fonepayOrder.order_number}</p><p style={{fontWeight:800}}>Advance outstanding: {money(Math.max(0,Number(fonepayOrder.cod_advance_required||0)-Number(fonepayOrder.cod_advance_paid||0)))}</p></div><button className="secondary" type="button" disabled={fonepayLoading} onClick={()=>setFonepayOrder(null)}>Close</button></div>{fonepayQr?<div style={{display:"grid",justifyItems:"center",gap:10,padding:16}}><img src={fonepayQr.qrImage} alt="Fonepay COD advance QR" style={{width:280,maxWidth:"100%"}}/><strong>Pay {money(fonepayQr.amount||0)}</strong><small>Reference: {fonepayQr.reference||"—"}</small><div style={{display:"flex",gap:8,flexWrap:"wrap",justifyContent:"center"}}><a className="secondary" href={fonepayQr.qrImage} download={`Suru-Fonepay-${fonepayOrder.order_number}.png`} onClick={()=>setFonepayError("")} style={{textDecoration:"none",display:"inline-flex",alignItems:"center",justifyContent:"center",padding:"10px 14px",borderRadius:8}}>Save QR Image</a><button className="secondary" type="button" onClick={shareCodAdvanceQr}>Share QR</button></div><button className="primary" type="button" disabled={fonepayLoading} onClick={checkCodAdvancePayment}>{fonepayLoading?"Checking…":"Check Payment Status"}</button></div>:<div className="admin-form" style={{padding:16}}><p>Generate a QR for the outstanding COD advance on this existing order.</p><button className="primary" type="button" disabled={fonepayLoading} onClick={()=>generateCodAdvanceQr(fonepayOrder)}>{fonepayLoading?"Generating QR…":"Generate QR"}</button></div>}{fonepayError&&<p className="message" style={{margin:16}}>{fonepayError}</p>}</div></div>}
      {paymentOrder&&<div className="modal-backdrop" onClick={e=>{if(e.target===e.currentTarget&&!paymentSaving)setPaymentOrder(null)}}><div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="manual-payment-title"><div className="page-title"><div><h2 id="manual-payment-title">Payments</h2><p>Order {paymentOrder.order_number}</p><p style={{fontWeight:800,margin:"8px 0 6px"}}>Outstanding balance: {money(manualPaymentDue(paymentOrder))}</p><p style={{margin:"0 0 8px",fontSize:13}}><strong>Payment status:</strong> {isDeliveredNcmCod(paymentOrder)?"Paid":prettyLabel(paymentOrder.payment_status||"pending")}{paymentOrder.payment_method?" · "+prettyLabel(paymentOrder.payment_method):""}</p>{String(paymentOrder.payment_method||"").toLowerCase()==="cod"&&Number(paymentOrder.cod_advance_paid||0)>0&&<div style={{margin:"0 0 8px",padding:"10px 12px",border:"1px solid var(--line,#eadbd5)",borderRadius:8,fontSize:13}}><strong>COD advance paid:</strong> {money(paymentOrder.cod_advance_paid)}<div><strong>Advance payment reference:</strong> {paymentOrder.cod_advance_fonepay_reference||paymentOrder.cod_advance_fonepay_trace_id||"No reference recorded"}</div>{paymentOrder.cod_advance_fonepay_paid_at&&<div><strong>Advance paid on:</strong> {formatNcmTimestamp(paymentOrder.cod_advance_fonepay_paid_at)}</div>}</div>}{isDeliveredNcmCod(paymentOrder)&&<div style={{margin:"0 0 8px",padding:"10px 12px",border:"1px solid var(--line,#eadbd5)",borderRadius:8,fontSize:13}}><strong>NCM COD collected:</strong> {money(ncmCodCollected(paymentOrder))}<div><strong>Calculation:</strong> Order total {money(paymentOrder.total)} − advance paid {money(paymentOrder.cod_advance_paid||0)}{Number(paymentOrder.manual_payment_amount||0)>0?" − other payment received "+money(paymentOrder.manual_payment_amount):""}</div></div>}{Number(paymentOrder.manual_payment_amount||0)>0&&<p style={{margin:"0 0 6px",fontSize:13,overflowWrap:"anywhere"}}><strong>Manually received:</strong> {money(paymentOrder.manual_payment_amount)}</p>}{paymentOrder.manual_payment_reference&&<p style={{margin:"0 0 6px",fontSize:13,overflowWrap:"anywhere"}}><strong>Payment ref:</strong> {paymentOrder.manual_payment_reference}</p>}{paymentOrder.manual_payment_note&&<p style={{margin:"0 0 8px",fontSize:13,overflowWrap:"anywhere"}}><strong>Note:</strong> {paymentOrder.manual_payment_note}</p>}{String(paymentOrder.payment_status||"").toLowerCase()==="paid"&&<p style={{margin:"0 0 12px",fontSize:13,overflowWrap:"anywhere"}}><strong>Paid</strong>{paymentOrder.manual_payment_method?" · "+(paymentOrder.manual_payment_method==="cash"?"Cash":"Bank transfer / Static QR"):""}{paymentOrder.manual_payment_amount!=null?" · "+money(paymentOrder.manual_payment_amount):""}{paymentOrder.manually_paid_at?" · "+new Date(paymentOrder.manually_paid_at).toLocaleDateString():""}</p>}</div><button className="secondary" type="button" disabled={paymentSaving} onClick={()=>setPaymentOrder(null)}>Close</button></div>{manualPaymentDue(paymentOrder)>0&&!["cancelled","returned"].includes(String(paymentOrder.order_status||"").toLowerCase())?<div className="admin-form"><label>Amount received (NPR)<input type="number" min="0.01" max={manualPaymentDue(paymentOrder)} step="0.01" value={paymentAmount} onChange={e=>setPaymentAmount(e.target.value)} required/><small>Enter the amount received now. A smaller amount will be saved as a partial payment.</small></label><label>Payment received via<select value={paymentMethod} onChange={e=>setPaymentMethod(e.target.value)}><option value="cash">Cash</option><option value="bank_transfer_static_qr">Bank transfer / Static QR</option></select></label><label>Bank transaction reference (optional)<input value={paymentReference} onChange={e=>setPaymentReference(e.target.value)} placeholder="Transaction ID / reference"/></label><label>Internal note (optional)<textarea rows="3" value={paymentNote} onChange={e=>setPaymentNote(e.target.value)} placeholder="e.g. received at delivery / verified bank transfer"/></label><p className="small-note">Only mark paid after you have actually received or verified the payment.</p><div style={{display:"flex",gap:8,justifyContent:"flex-end",marginTop:16}}><button className="secondary" type="button" disabled={paymentSaving} onClick={()=>setPaymentOrder(null)}>Cancel</button><button className="primary" type="button" disabled={paymentSaving||!Number(paymentAmount)||Number(paymentAmount)<=0||Number(paymentAmount)>manualPaymentDue(paymentOrder)} onClick={submitManualPayment}>{paymentSaving?"Saving…":Number(paymentAmount)>0&&Number(paymentAmount)<manualPaymentDue(paymentOrder)?"Record Partial Payment":"Confirm Payment Received"}</button></div></div>:<div className="admin-form"><p>{manualPaymentDue(paymentOrder)<=0?"No outstanding balance remains for this order.":"Payments for cancelled or returned orders are view-only."}</p></div>}</div></div>}

      {branchContactsOrder&&<div className="modal-backdrop" onClick={e=>{if(e.target===e.currentTarget)setBranchContactsOrder(null)}}><div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="ncm-branch-contacts-title" style={{width:"min(760px, calc(100vw - 24px))",maxHeight:"85vh",overflow:"auto"}}><div className="page-title"><div><h2 id="ncm-branch-contacts-title">NCM Branch Contacts</h2><p>Order {branchContactsOrder.order_number||"—"}</p></div><button className="secondary" type="button" onClick={()=>setBranchContactsOrder(null)}>Close</button></div>
        {(()=>{const order=branchContactsOrder;const destName=String(order.ncm_destination_branch||order.destination_branch_name||order.destination_branch||"").trim();const branchName=b=>String(getNcmBranchName(b)||"").trim();const field=(b,keys)=>{for(const k of keys){const v=b?.[k];if(v!==undefined&&v!==null&&String(v).trim())return String(v).trim()}return ""};const findBranch=name=>(branches||[]).find(b=>branchName(b).toLowerCase()===String(name||"").toLowerCase());const dest=findBranch(destName);const phone=dest?field(dest,["phone","phone_number","contact_number","mobile","mobile_number","telephone","tel"]):String(order.destination_branch_phone||order.ncm_destination_branch_phone||"").trim();const address=dest?field(dest,["address","branch_address","location","full_address"]):String(order.destination_branch_address||order.ncm_destination_branch_address||"").trim();return <div style={{display:"grid",gap:14}}>
          <section className="card" style={{padding:14}}><h3 style={{marginTop:0}}>Destination branch for this order</h3><div style={{display:"grid",gap:8}}><div><small>Branch</small><div style={{fontWeight:700}}>{destName||"No destination branch saved on this order"}</div></div><div><small>Address</small><div>{address||"Address not available"}</div></div><div><small>Contact phone</small><div>{phone?(<a href={"tel:"+phone.replace(/[^+\\d]/g,"")} style={{fontWeight:700}}>{phone}</a>):"Phone number not available"}</div></div>{!dest&&destName&&<small>Branch contact could not be matched in the currently loaded NCM branch list.</small>}</div></section>
          <section><h3>Search all NCM branches</h3>{ncmBranchMessage&&<div className="message">{ncmBranchMessage}</div>}{ncmSyncMessage&&<div className="message">{ncmSyncMessage}</div>}{!branches?.length&&<button className="secondary" type="button" disabled={ncmBusy} onClick={()=>loadNcmBranches?.()}>{ncmBusy?"Loading NCM branches…":"Load NCM branches"}</button>}<input type="search" value={branchContactsSearch} onChange={e=>setBranchContactsSearch(e.target.value)} placeholder="Type branch name…" aria-label="Search NCM branches by branch name" style={{width:"100%",boxSizing:"border-box",marginBottom:10}}/><div style={{display:"grid",gap:8}}>{(branches||[]).filter(b=>{const q=branchContactsSearch.trim().toLocaleLowerCase();return !q||branchName(b).toLocaleLowerCase().startsWith(q)}).sort((a,b)=>branchName(a).localeCompare(branchName(b))).slice(0,100).map((b,i)=>{const name=branchName(b);const ph=field(b,["phone","phone_number","contact_number","mobile","mobile_number","telephone","tel"]);const addr=field(b,["address","branch_address","location","full_address"]);return <div key={String(b.id||b.branch_id||name||i)} style={{border:"1px solid var(--line,#eadbd5)",borderRadius:9,padding:11,display:"grid",gap:4}}><strong>{name||"Unnamed branch"}</strong><span>{addr||"Address not available"}</span><span>{ph?<a href={"tel:"+ph.replace(/[^+\\d]/g,"")}>{ph}</a>:"Phone number not available"}</span></div>})}{!branches?.length&&!ncmBusy&&!ncmSyncMessage&&<div className="message">No NCM branch data is loaded yet. Use Load NCM branches above.</div>}{ncmBusy&&!branches?.length&&<div className="message">Loading NCM branches…</div>}{branches?.length&&branchContactsSearch.trim()&&!branches.some(b=>branchName(b).toLocaleLowerCase().startsWith(branchContactsSearch.trim().toLocaleLowerCase()))&&<div className="message">No branch names start with “{branchContactsSearch}”.</div>}</div></section>
        </div>})()}
      </div></div>}

      {exchangeOrder&&<div className="modal-backdrop" onClick={()=>!busy&&!exchangeLoading&&!exchangeVariantLoading&&setExchangeOrder(null)}><div className="modal-card" role="dialog" aria-modal="true" onClick={e=>e.stopPropagation()}><div className="page-title"><div><h3>Exchange Product</h3><p>Order {exchangeOrder.order_number} · NCM #{exchangeOrder.ncm_order_id}</p></div><button className="secondary" type="button" onClick={()=>setExchangeOrder(null)} disabled={exchangeLoading||exchangeVariantLoading||!!busy}>Close</button></div><p>Select which ordered item is being exchanged, then choose its replacement product, colour and size.</p>{exchangeLoading?<p>Loading products and order items…</p>:<div className="admin-form">{exchangeOriginalItems.length>1&&<label>Original order item<select value={exchangeOriginalItemId} onChange={e=>{const item=exchangeOriginalItems.find(x=>x.id===e.target.value);setExchangeOriginalItemId(e.target.value);setExchangeQuantity(Math.max(1,Number(item?.quantity)||1));}}><option value="">Choose item being exchanged</option>{exchangeOriginalItems.map(item=><option key={item.id} value={item.id}>{[item.product_code,item.product_name,item.color,item.size,"Qty "+item.quantity].filter(Boolean).join(" · ")}</option>)}</select></label>}{exchangeOriginalItems.length===1&&<small>Original item: {[exchangeOriginalItems[0].product_code,exchangeOriginalItems[0].product_name,exchangeOriginalItems[0].color,exchangeOriginalItems[0].size,"Qty "+exchangeOriginalItems[0].quantity].filter(Boolean).join(" · ")}</small>}<label>Exchange product<select value={exchangeProductId} onChange={async e=>{const productId=e.target.value;setExchangeProductId(productId);setExchangeVariants([]);setExchangeColor("");setExchangeSize("");setExchangeVariantError("");if(!productId)return;setExchangeVariantLoading(true);try{const r=await supabase.from("product_sizes").select("id,size,color,stock,is_active").eq("product_id",productId).eq("is_active",true).order("color").order("size");if(r.error)throw r.error;const variants=r.data||[];setExchangeVariants(variants);const colors=[...new Set(variants.map(exchangeVariantColorKey))].sort((a,b)=>a.localeCompare(b));const initialColor=colors.length===1?colors[0]:"";setExchangeColor(initialColor);const initialColorVariants=initialColor?variants.filter(v=>exchangeVariantColorKey(v)===initialColor):[];const sizes=[...new Set(initialColorVariants.map(v=>String(v.size||"").trim()).filter(Boolean))];setExchangeSize(sizes.length===1?sizes[0]:"");if(!variants.length)setExchangeVariantError("No active colour/size variants are configured for this product.");}catch(err){setExchangeVariantError(err?.message||"Unable to load product variants.");}finally{setExchangeVariantLoading(false);}}}><option value="">Choose product</option>{[...exchangeProducts].sort((a,b)=>String(a.product_code||a.sku||"").localeCompare(String(b.product_code||b.sku||""),undefined,{numeric:true,sensitivity:"base"})).map(p=><option key={p.id} value={p.id}>{[p.product_code||p.sku,p.name].filter(Boolean).join(" — ")||"Product"}{p.price!=null?" — "+money(p.price):""}</option>)}</select></label>{exchangeProductId&&<><label>Colour<select value={exchangeColor} disabled={exchangeVariantLoading||!exchangeColorOptions.length} onChange={e=>{const nextColor=e.target.value;setExchangeColor(nextColor);const rows=exchangeVariants.filter(v=>exchangeVariantColorKey(v)===nextColor);const sizes=[...new Set(rows.map(v=>String(v.size||"").trim()).filter(Boolean))];setExchangeSize(sizes.length===1?sizes[0]:"");}}><option value="">Choose colour</option>{exchangeColorOptions.map(key=>{const rows=exchangeVariants.filter(v=>exchangeVariantColorKey(v)===key);const hasStock=rows.some(v=>Number(v.stock||0)>=exchangeQuantity);return <option key={key} value={key} disabled={!hasStock}>{key==="__no_color__"?"Not specified":key}{hasStock?"":" — insufficient stock"}</option>})}</select></label><label>Size<select value={exchangeSize} disabled={!exchangeColor||exchangeVariantLoading||!exchangeSizeOptions.length} onChange={e=>setExchangeSize(e.target.value)}><option value="">Choose size</option>{exchangeSizeOptions.map(size=>{const variant=exchangeColorVariants.find(v=>String(v.size||"").trim()===size);const stock=Number(variant?.stock||0);return <option key={size} value={size} disabled={stock<exchangeQuantity}>{size} — {stock} available{stock<exchangeQuantity?" (insufficient)":""}</option>})}</select></label><small style={{display:"block",color:"var(--muted,#766970)"}}>Required quantity: {exchangeQuantity}{selectedExchangeVariant?" · Selected stock: "+selectedExchangeStock:""}</small></>}{exchangeVariantLoading&&<p>Loading colour and size options…</p>}{exchangeVariantError&&<div className="message error">{exchangeVariantError}</div>}{exchangeProductId&&exchangeVariants.length>0&&!exchangeColorOptions.some(key=>exchangeVariants.filter(v=>exchangeVariantColorKey(v)===key).some(v=>Number(v.stock||0)>=exchangeQuantity))&&<div className="message error">No colour/size variant has enough stock for {exchangeQuantity} unit(s).</div>}<div style={{display:"flex",gap:8,justifyContent:"flex-end",marginTop:16}}><button className="secondary" type="button" onClick={()=>setExchangeOrder(null)} disabled={!!busy||exchangeVariantLoading}>Cancel</button><button className="primary" type="button" disabled={!exchangeOriginalItemId||!exchangeProductId||!exchangeVariantInStock||exchangeVariantLoading||!!busy} onClick={async()=>{const p=exchangeProducts.find(x=>String(x.id)===String(exchangeProductId));if(!p||!selectedExchangeVariant||!exchangeOriginalItemId)return;const originalItem=exchangeOriginalItems.find(item=>item.id===exchangeOriginalItemId);if(!originalItem)return;const colorLabel=selectedExchangeVariant.color||"Not specified";const variantLabel="Colour: "+colorLabel+" · Size: "+selectedExchangeVariant.size;if(!confirm("Exchange "+(originalItem.product_name||"selected order item")+" (Qty "+exchangeQuantity+") for "+p.name+" ("+variantLabel+")? "+exchangeQuantity+" unit(s) will be deducted from this exact inventory variant. This does not automatically return the original shipment; process that separately in NCM."))return;setExchangeOrder(null);await runNcm(exchangeOrder,"exchange",{original_order_item_id:originalItem.id,exchange_product_id:p.id,exchange_size_id:selectedExchangeVariant.id,exchange_product_name:p.name,exchange_variant_label:variantLabel,exchange_product:p});}}>Create Exchange Shipment</button></div></div>}</div></div>}
      {resultModal&&<div className="modal-backdrop ncm-result-backdrop" onClick={e=>{if(e.target===e.currentTarget)setResultModal(null)}}>
        <div className="modal-card ncm-result-modal" role="dialog" aria-modal="true">
          <div className="ncm-result-header">
            <div><h2>{resultModal.action==="error"?"NCM Error":resultModal.action==="details"?"NCM Order Details":resultModal.action==="status_history"?"Status History":resultModal.action==="comments"?"NCM Comments":resultModal.action==="inventory"?"Inventory Updated":"NCM Action"}</h2><small>{resultModal.order?.order_number||""}{resultModal.order?.ncm_order_id?" • NCM #"+resultModal.order.ncm_order_id:""}</small></div>
            <button className="ncm-close-button" onClick={()=>setResultModal(null)} aria-label="Close">×</button>
          </div>
          <div className="ncm-result-body">{renderModalBody()}</div>
          <div className="ncm-result-footer"><button className="secondary" onClick={()=>setResultModal(null)}>Close</button></div>
        </div>
      </div>}
    </>
  );
}
