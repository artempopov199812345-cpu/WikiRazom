import { useText } from "../settings/SettingsProvider";
import { useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { Alert, FileButton, Textarea, Button, Group, Modal, Select, Stack, TextInput } from "@mantine/core";
import { api } from "../api";
import { GoogleImportButton } from "../google/GoogleImportAction";
import { useAsync } from "../hooks";
import { notifyError } from "../notify";
import { useSpaceContext } from "./SpaceContext";

interface CreatePageModalProps {
    opened: boolean;
    onClose: () => void;
    spaceId: string;
    parentId: string | null;
}

/** Asks for a title, creates the page and opens it straight in the editor. */
export function CreatePageModal({ opened, onClose, spaceId, parentId }: CreatePageModalProps) {
    const ui=useText();
    const navigate = useNavigate();
    const { bumpTree } = useSpaceContext();
    const [title, setTitle] = useState("");
    const [content,setContent]=useState("");
    const [media,setMedia]=useState(new Map<string,File>());
    const [progress,setProgress]=useState("");
    const [reading,setReading]=useState(false);
    async function read(file:File|null){
        if(!file)return;
        setReading(true);
        try {
            const {importText}=await import("../documents");
            const images=new Map<string,File>();
            const result=await importText(file,images,setProgress);
            setMedia(images);
            setContent(result);
            setTitle(file.name.replace(/\.[^.]+$/,"").slice(0,300));
        } catch(e){notifyError(e,"Не вдалося прочитати документ");}
        finally{setReading(false);setProgress("");}
    }
    const [busy, setBusy] = useState(false);
    // Without the list the page is created as before, from nothing.
    const templates = useAsync(opened ? () => api.listTemplates(spaceId) : null, [opened, spaceId]);
    const [templateId, setTemplateId] = useState<string | null>(null);
    const template = content ? undefined : templates.data?.find((item) => item.id === templateId);

    useEffect(() => {
        if (!opened) {setTitle("");setContent("");setMedia(new Map());setTemplateId(null);}
    }, [opened]);

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        const trimmed = title.trim();
        if (!trimmed || busy || reading) return;
        setBusy(true);
        try {
            const page = await api.createPage({ spaceId, parentId, title: trimmed, ...(template ? { templateId: template.id } : { contentMd: content }) });
            if(media.size){
                let body=content;
                try{
                    for(const [key,file] of media){
                        if(!body.includes("![]("+key+")"))continue;
                        const uploaded=await api.uploadAttachment(page.id,file);
                        body=body.replaceAll("![]("+key+")","![]("+uploaded.url+")");
                    }
                }catch(error){notifyError(error,ui("Частину зображень не завантажено","Some images failed to upload"));}
                if(body!==content)try{
                    await api.updatePage(page.id,{baseVersion:page.version,contentMd:body});
                }catch(error){notifyError(error,ui("Додайте зображення з вкладень","Insert images from attachments"));}
            }
            bumpTree();
            onClose();
            navigate(`/p/${page.id}?edit=1`);
        } catch (error) {
            notifyError(error, "Не вдалося створити сторінку");
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal opened={opened} onClose={reading||busy?()=>{}:onClose} title={parentId ? ui("Нова підсторінка","New subpage") : ui("Нова сторінка","New page")} centered>
            <form onSubmit={submit}>
                <Stack gap="md">
                    <TextInput
                        label={ui("Назва","Title")}
                        placeholder={ui("Наприклад, Онбординг нового співробітника","For example, Onboarding a new colleague")}
                        value={title}
                        onChange={(event) => setTitle(event.currentTarget.value)}
                        data-autofocus
                        required
                        maxLength={300}
                    />
                    {!content && templates.data !== undefined && templates.data.length > 0 && (
                        <Select
                            label={ui("Шаблон","Template")}
                            placeholder={ui("Порожня сторінка","Blank page")}
                            description={template?.description}
                            data={templates.data.map((item) => ({ value: item.id, label: item.spaceId ? item.name : `${item.name} · ${ui("уся вікі","whole wiki")}` }))}
                            value={templateId}
                            onChange={setTemplateId}
                            searchable
                            clearable
                        />
                    )}
                    <FileButton onChange={read} accept=".docx,.pdf,.md,.markdown,.txt" disabled={busy||reading}>
                        {props=><Button {...props} variant="light" loading={reading}>{ui("Імпорт з файлу · Word, PDF, MD, TXT","Import file · Word, PDF, MD, TXT")}</Button>}
                    </FileButton>
                    {progress && <Alert>{progress}</Alert>}
                    {content && <>
                        <Alert>{ui("Перевірте верстку й розпізнаний текст. Зображень Word","Review the text before creating a page. Check layout and OCR. Word images")} · {media.size}</Alert>
                        <Textarea disabled={busy} label={ui("Вміст у Markdown","Markdown content")} minRows={4} maxRows={9} autosize value={content} onChange={e=>setContent(e.currentTarget.value)}/>
                        <Button variant="subtle" onClick={()=>{setContent("");setMedia(new Map());}}>{ui("Очистити імпорт","Clear import")}</Button>
                    </>}
                    <Group justify="space-between" gap="sm">
                        <GoogleImportButton request={{ kind: "doc-page", spaceId, parentId }} label={ui("Імпортувати з Google Drive","Import from Google Drive")} onBeforeStart={onClose} />
                        <Group justify="flex-end" ml="auto">
                            <Button variant="default" onClick={onClose} disabled={busy||reading}>
                                {ui("Скасувати","Cancel")}</Button>
                            <Button type="submit" loading={busy} disabled={!title.trim()||reading}>
                                {ui("Створити","Create")}</Button>
                        </Group>
                    </Group>
                </Stack>
            </form>
        </Modal>
    );
}
