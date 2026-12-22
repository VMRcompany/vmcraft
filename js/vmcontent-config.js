// Public VMContent settings (no secrets: the publishable key is safe to publish, access is limited by RLS).
window.VMC_CONFIG = {
  supabaseUrl: "https://zgmanmlfhoizvjwixkir.supabase.co",
  anonKey: "sb_publishable_FOaQDWLFSaLjkLHrVh_kGQ_xWA4elTA",
  workerUrl: "https://vmcontent.vmcontent-a4c35b.workers.dev",
  storageUrl: "https://zgmanmlfhoizvjwixkir.supabase.co/functions/v1/vmstorage",
  // Used when supabase.co does not open; net.json adds more without changing the code.
  bridges: [
    "https://script.google.com/macros/s/AKfycbz-gUYybDE6KxFrCrJoyqxu66hnIl0EogFRMsKL7I84019VcPtr_VKhR6XwFcB4DbxDjA/exec",
    "https://script.google.com/macros/s/AKfycbxGp1A_DPW_eaRrcyXPYfeWW1VA1Gbot5PUoBSNFujE5n1M_CtNXxUQFNC96QLcGwuzKw/exec"
  ],
  netMirrors: [
    "/net.json",
    "https://raw.githubusercontent.com/VMRcompany/vmcraft/main/net.json",
    "https://cdn.jsdelivr.net/gh/VMRcompany/vmcraft@main/net.json",
    "https://vmcraft-9164f.web.app/net.json"
  ],
  firebase: {
    apiKey: "AIzaSyBWBqApNYyW69SAMS64px8T66bxKWCuLao",
    authDomain: "vmcraft-9164f.firebaseapp.com",
    projectId: "vmcraft-9164f",
    appId: "1:457683969471:web:78c5e3a800f7e00257ed0a"
  }
};
