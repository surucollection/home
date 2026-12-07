import React,{useEffect,useState} from "react";
import {supabase} from "../../lib/api.js";

const TICKET_TYPES=[
  {value:"General",label:"General"},
  {value:"Order Processing",label:"Order Processing"},
  {value:"Return",label:"Return"},
  {value:"Pickup",label:"Pickup"},
  {value:"COD Transfer",label:"COD Transfer"}
];

async function callNcmAdmin(body){
  const {data,error}=await supabase.functions.invoke("ncm-admin",{body});
  if(error){
    let message=error.message||"NCM request failed.";
    try{
      const payload=await error.context?.json?.();
      message=payload?.error||payload?.message||message;
    }catch{}
    throw new Error(message);
  }
  if(data?.error)throw new Error(data.error);
  if(data?.success===false)throw new Error(data.message||"NCM did not accept the ticket.");
  return data||{};
}

export default function NcmTicketModal({open,onClose}){
  const [ticketType,setTicketType]=useState("General");
  const [relatedReference,setRelatedReference]=useState("");
  const [message,setMessage]=useState("");
  const [pickupPackets,setPickupPackets]=useState("");
  const [pickupBranch,setPickupBranch]=useState("");
  const [pickupAddress,setPickupAddress]=useState("");
  const [branches,setBranches]=useState([]);
  const [loadingBranches,setLoadingBranches]=useState(false);
  const [bankName,setBankName]=useState("NIC Asia");
  const [bankAccountName,setBankAccountName]=useState("Suru Collection");
  const [bankAccountNumber,setBankAccountNumber]=useState("0464150127660002");
  const [tickets,setTickets]=useState([]);
  const [loadingHistory,setLoadingHistory]=useState(false);
  const [submitting,setSubmitting]=useState(false);
  const [notice,setNotice]=useState("");
  const [error,setError]=useState("");

  const loadHistory=async()=>{
    setLoadingHistory(true);
    try{
      const data=await callNcmAdmin({action:"ticket_history"});
      setTickets(Array.isArray(data.tickets)?data.tickets:[]);
    }catch(e){
      setError(e?.message||"Unable to load NCM ticket history.");
    }finally{
      setLoadingHistory(false);
    }
  };

  useEffect(()=>{
    if(open){
      setError("");
      setNotice("");
      loadHistory();
    }
    if(open&&ticketType==="Pickup")loadBranches();
  },[open,ticketType]);

  if(!open)return null;
  const isCodTransfer=ticketType==="COD Transfer";
  const isPickup=ticketType==="Pickup";

  const extractBranches=value=>{
    if(Array.isArray(value))return value;
    if(!value||typeof value!=="object")return [];
    for(const key of ["branches","data","results","result"]) {
      const found=extractBranches(value[key]);
      if(found.length)return found;
    }
    return [];
  };

  const loadBranches=async()=>{
    setLoadingBranches(true);
    try{
      const data=await callNcmAdmin({action:"branches"});
      setBranches(extractBranches(data));
    }catch(e){
      setError(e?.message||"Unable to load NCM branches.");
    }finally{
      setLoadingBranches(false);
    }
  };

  const submit=async event=>{
    event.preventDefault();
    setError("");
    setNotice("");
    setSubmitting(true);
    try{
      let data;
      if(isCodTransfer){
        if(!bankName.trim()||!bankAccountName.trim()||!bankAccountNumber.trim()){
          throw new Error("Complete all three bank details before submitting the COD Transfer ticket.");
        }
        data=await callNcmAdmin({
          action:"create_ticket",
          ticket_type:"COD Transfer",
          bank_name:bankName.trim(),
          bank_account_name:bankAccountName.trim(),
          bank_account_number:bankAccountNumber.trim()
        });
      }else{
        if(message.trim().length<3)throw new Error("Enter a ticket message with at least 3 characters.");
        if(isPickup){
          const packetCount=Number(pickupPackets);
          if(!Number.isInteger(packetCount)||packetCount<1)throw new Error("Enter a valid number of packets (at least 1).");
          if(!pickupBranch.trim())throw new Error("Select the nearest NCM branch for pickup.");
          if(!pickupAddress.trim())throw new Error("Enter the pickup address.");
        }
        data=await callNcmAdmin({
          action:"create_ticket",
          ticket_type:ticketType,
          related_reference:relatedReference.trim(),
          message:message.trim(),
          ...(isPickup?{
            pickup_packets:Number(pickupPackets),
            pickup_branch:pickupBranch,
            pickup_address:pickupAddress.trim()
          }:{})
        });
      }
      const ticketNumber=data.ticket_id?"Ticket #"+data.ticket_id:"Ticket submitted (NCM did not return a ticket number).";
      setNotice((data.message||"Ticket submitted successfully.")+" "+ticketNumber);
      setMessage("");
      setRelatedReference("");
      setPickupPackets("");
      setPickupBranch("");
      setPickupAddress("");
      setBankName("NIC Asia");
      setBankAccountName("Suru Collection");
      setBankAccountNumber("0464150127660002");
      await loadHistory();
      if(data.persistence_warning)setError(data.persistence_warning);
    }catch(e){
      setError(e?.message||"Unable to submit the NCM ticket.");
    }finally{
      setSubmitting(false);
    }
  };

  const formatDate=value=>{
    if(!value)return "—";
    const date=new Date(value);
    return Number.isFinite(date.getTime())?date.toLocaleString():"—";
  };

  return <div className="modal-backdrop" onClick={e=>{if(e.target===e.currentTarget&&!submitting)onClose()}}>
    <section className="modal-card" role="dialog" aria-modal="true" aria-labelledby="ncm-ticket-title" onClick={e=>e.stopPropagation()} style={{width:"min(760px, calc(100vw - 28px))",maxWidth:760,maxHeight:"min(90vh, 920px)",overflowY:"auto"}}>
      <div className="page-title">
        <div>
          <h3 id="ncm-ticket-title">Create NCM Ticket</h3>
          <p>Submit a support or COD transfer ticket directly to Nepal Can Move.</p>
        </div>
        <button className="secondary" type="button" onClick={onClose} disabled={submitting}>Close</button>
      </div>

      {notice&&<div className="message success" role="status" aria-live="polite">{notice}</div>}
      {error&&<div className="message error" role="alert">{error}</div>}

      <form className="admin-form" onSubmit={submit}>
        <label>Ticket Type *
          <select value={ticketType} onChange={e=>{setTicketType(e.target.value);setError("");setNotice("");}} disabled={submitting}>
            {TICKET_TYPES.map(type=><option key={type.value} value={type.value}>{type.label}</option>)}
          </select>
        </label>

        {isCodTransfer?(
          <>
            <div className="admin-edit-order-notice">
              <strong>COD Transfer Request</strong>
              <p>Enter the bank account where NCM should transfer your COD settlement. These details are sent directly to NCM and are not stored in Suru Collection's ticket history.</p>
            </div>
            <div className="form-grid">
              <label>Bank Name *
                <input value={bankName} onChange={e=>setBankName(e.target.value)} maxLength={120} required disabled={submitting} placeholder="e.g. Nepal Bank Limited"/>
              </label>
              <label>Bank Account Holder Name *
                <input value={bankAccountName} onChange={e=>setBankAccountName(e.target.value)} maxLength={120} required disabled={submitting} placeholder="Name as registered with the bank"/>
              </label>
              <label>Bank Account Number *
                <input value={bankAccountNumber} onChange={e=>setBankAccountNumber(e.target.value)} maxLength={80} required disabled={submitting} placeholder="Enter account number" autoComplete="off"/>
              </label>
            </div>
          </>
        ):(
          <>
            <label>Related Order / NCM Shipment ID <span className="optional-label">(optional)</span>
              <input value={relatedReference} onChange={e=>setRelatedReference(e.target.value)} maxLength={160} disabled={submitting} placeholder="Enter Suru order number or NCM shipment ID"/>
            </label>
            {isPickup&&<>
              <div className="admin-edit-order-notice" style={{background:"#fff5f5",borderColor:"#f3c6cb",color:"#a52d3d"}}>
                <strong>Pickup charge notice</strong>
                <p>Pickup requests for less than 5 packets may be charged at Rs. 15 per packet by NCM.</p>
              </div>
              <label>Number Of Packets *
                <input type="number" min="1" step="1" inputMode="numeric" value={pickupPackets} onChange={e=>setPickupPackets(e.target.value)} required disabled={submitting} placeholder="Enter Number Of Packets"/>
              </label>
              <label>Select Nearest NCM Branch for Pickup *
                <select value={pickupBranch} onChange={e=>setPickupBranch(e.target.value)} required disabled={submitting||loadingBranches}>
                  <option value="">{loadingBranches?"Loading NCM branches…":"Select nearest NCM branch"}</option>
                  {branches.map((branch,index)=>{
                    const name=branch?.name||branch?.branch_name||branch?.title||branch?.branch||"";
                    return name?<option key={branch?.id||name+index} value={name}>{name}</option>:null;
                  })}
                </select>
                {!loadingBranches&&!branches.length&&<small className="form-note">NCM branches could not be loaded. Refresh or try again.</small>}
                <button className="secondary" type="button" onClick={loadBranches} disabled={loadingBranches||submitting}>{loadingBranches?"Loading…":"Refresh branch list"}</button>
              </label>
              <label>Pickup Address *
                <textarea rows={2} maxLength={500} value={pickupAddress} onChange={e=>setPickupAddress(e.target.value)} required disabled={submitting} placeholder="Enter complete pickup address"/>
              </label>
            </>}
            <label>Message *
              <textarea rows={6} maxLength={5000} value={message} onChange={e=>setMessage(e.target.value)} required disabled={submitting} placeholder="Describe the issue or request for Nepal Can Move…"/>
              <small className="form-note">{message.length}/5000 characters</small>
            </label>
          </>
        )}

        <div style={{display:"flex",gap:8,justifyContent:"flex-end",flexWrap:"wrap"}}>
          <button className="secondary" type="button" disabled={submitting} onClick={onClose}>Cancel</button>
          <button className="primary" type="submit" disabled={submitting||(!isCodTransfer&&message.trim().length<3)||(isPickup&&(!Number.isInteger(Number(pickupPackets))||Number(pickupPackets)<1||!pickupBranch||!pickupAddress.trim()))||(isCodTransfer&&(!bankName.trim()||!bankAccountName.trim()||!bankAccountNumber.trim()))}>
            {submitting?"Submitting to NCM…":isCodTransfer?"Create COD Transfer Ticket":isPickup?"Create Pickup Ticket":"Submit NCM Ticket"}
          </button>
        </div>
      </form>

      <div className="card" style={{marginTop:18}}>
        <div className="page-title">
          <div><h4>Recently Submitted Tickets</h4><p>Ticket references submitted from Suru Collection Admin.</p></div>
          <button className="secondary" type="button" onClick={loadHistory} disabled={loadingHistory||submitting}>{loadingHistory?"Loading…":"Refresh"}</button>
        </div>
        {loadingHistory&&!tickets.length?<p>Loading ticket history…</p>:tickets.length?
          <div className="table-wrap">
            <table className="admin-orders-table" style={{width:"100%",minWidth:480}}>
              <thead><tr><th>Ticket</th><th>Type</th><th>Submitted</th><th>Status</th></tr></thead>
              <tbody>{tickets.map(ticket=><tr key={ticket.id}>
                <td><strong>{ticket.ticket_id?"#"+ticket.ticket_id:"—"}</strong></td>
                <td>{ticket.ticket_type}</td>
                <td>{formatDate(ticket.created_at)}</td>
                <td>{ticket.ticket_status||"submitted"}</td>
              </tr>)}</tbody>
            </table>
          </div>
        :<p>No tickets have been submitted from this admin panel yet.</p>}
        <small className="form-note">NCM ticket attachments are not included because the documented vendor ticket API does not expose a file-upload field or endpoint.</small>
      </div>
    </section>
  </div>;
}
