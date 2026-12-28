import { useEffect, useState } from "react";
import { Alert, Button, Menu } from "@mantine/core";

/** Sign-in through the identity provider: whether it is on, linked to this account, and the only way in. */
export function useIdentityStatus() {
    const [status,setStatus]=useState({enabled:false,linked:false,required:false});
    useEffect(()=>{
        fetch("/api/identity/status",{cache:"no-store"}).then(r=>r.json()).then(setStatus).catch(()=>{});
    },[]);
    return status;
}

export function IdentityButton({link=false}:{link?:boolean}) {
    const status=useIdentityStatus();
    const [busy,setBusy]=useState(false);
    const [failed,setFailed]=useState(false);
    const error=new URLSearchParams(location.search).get("identity");
    if(!status.enabled) return null;
    const start=async()=>{
        setBusy(true);
        try {
            const res=await fetch("/api/identity/start",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({link})});
            if(!res.ok) throw Error();
            window.location.assign((await res.json()).url);
        } catch { setFailed(true); setBusy(false); }
    };
    if(link && status.required) return null;
    if(link) return <Menu.Item closeMenuOnClick={false} disabled={status.linked || busy} onClick={start}>
        {status.linked ? "Keycloak підключено" : failed ? "Keycloak недоступний" : "Підключити Keycloak"}
    </Menu.Item>;
    return <>
        <Button variant="default" fullWidth type="button" loading={busy} onClick={start}>Увійти через Keycloak</Button>
        {status.required && <Alert>Двофакторний вхід. Щоб відновити пароль, виберіть «Забули пароль?» на екрані Keycloak.</Alert>}
        {(failed || error) && <Alert color="orange">{status.required ? "Перевірте доступ до облікового запису й другий фактор у Keycloak." : error==="unlinked" ? "Спочатку увійдіть за паролем вікі й підключіть Keycloak у меню профілю." : "Не вдалося увійти через Keycloak. Спробуйте локальний вхід."}</Alert>}
    </>;
}
