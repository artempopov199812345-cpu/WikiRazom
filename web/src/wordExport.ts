import { Document, HeadingLevel, Paragraph, TextRun, Packer, ExternalHyperlink, Table, TableCell, TableRow, WidthType, ImageRun, type ParagraphChild } from "docx";
import { marked, type Token } from "marked";
import { type ImageTag, readImageTag } from "../../server/src/content/images.js";

/** Tokens of an image stored as HTML (it has a width or a caption): the image, then its caption on a line of its own. */
function withImages(token:Token):(Token & Pick<ImageTag,"width">)[] {
    const image=token.type==="html"?readImageTag(token.raw):undefined;
    if(!image)return [token];
    const {url,alt,width,caption}=image;
    const text=(value:string)=>({type:"text",raw:value,text:value});
    return [{type:"image",raw:token.raw,href:url,text:alt,width},...(caption?[{type:"br",raw:""},{type:"em",raw:caption,text:caption,tokens:[text(caption)]}]:[])];
}

async function inline(tokens:Token[], bold=false, italics=false):Promise<ParagraphChild[]> {
    const out:ParagraphChild[]=[];
    for(const t of tokens.flatMap(withImages)){
        if(t.type==="strong"||t.type==="em"){
            out.push(...await inline(t.tokens ?? [],bold||t.type==="strong",italics||t.type==="em"));
        } else if(t.type==="link"||t.type==="image"){
            let url:URL;
            try {url=new URL(t.href,location.href);} catch {out.push(new TextRun(t.text)); continue;}
            if(!["https:","http:","mailto:"].includes(url.protocol)){out.push(new TextRun(t.text));continue;}
            if(t.type==="image" && url.origin===location.origin && url.pathname.startsWith("/api/attachments/")){
                try {
                    const r=await fetch(url,{redirect:"error"});
                    if(!r.ok)throw Error();
                    const blob=await r.blob();
                    if(!["image/jpeg","image/png","image/gif"].includes(blob.type))throw Error();
                    const bitmap=await createImageBitmap(blob);
                    const scale=Math.min(1,570/bitmap.width,780/bitmap.height,(t.width??bitmap.width)/bitmap.width);
                    const transformation={width:Math.round(bitmap.width*scale),height:Math.round(bitmap.height*scale)};
                    bitmap.close();
                    out.push(new ImageRun({type:blob.type==="image/jpeg"?"jpg":blob.type==="image/gif"?"gif":"png",data:new Uint8Array(await blob.arrayBuffer()),transformation}));
                    continue;
                } catch { /* Залишаємо доступне посилання на оригінал. */ }
            }
            out.push(new ExternalHyperlink({link:url.href,children:[new TextRun({text:t.text || url.href,style:"Hyperlink"})]}));
        } else if(t.type==="br")out.push(new TextRun({break:1}));
        else if("tokens" in t && t.tokens)out.push(...await inline(t.tokens,bold,italics));
        else out.push(new TextRun({text:"text" in t?t.text:t.raw,bold,italics,...(t.type==="codespan"?{font:"Consolas"}:{})}));
    }
    return out;
}

export async function wordExport(title:string,markdown:string){
    const children:(Paragraph|Table)[]=[new Paragraph({heading:HeadingLevel.TITLE,text:title})];
    const levels=[HeadingLevel.HEADING_1,HeadingLevel.HEADING_2,HeadingLevel.HEADING_3,HeadingLevel.HEADING_4,HeadingLevel.HEADING_5,HeadingLevel.HEADING_6];
    for(const t of marked.lexer(markdown)){
        if(t.type==="space"||t.type==="def")continue;
        if(t.type==="table"){
            const rows:TableRow[]=[];
            for(const row of [t.header,...t.rows]){
                const cells:TableCell[]=[];
                for(const cell of row)cells.push(new TableCell({children:[new Paragraph({children:await inline(cell.tokens,!rows.length)})]}));
                rows.push(new TableRow({children:cells,tableHeader:!rows.length}));
            }
            children.push(new Table({rows,width:{size:100,type:WidthType.PERCENTAGE}}));
        } else if(t.type==="list"){
            for(const [i,item] of t.items.entries()){
                const prefix=t.ordered?String(Number(t.start)+i)+". ":"• ";
                children.push(new Paragraph({children:[new TextRun(prefix),...await inline(item.tokens)]}));
            }
        } else if(t.type==="code"){
            for(const line of t.text.split("\n"))children.push(new Paragraph({children:[new TextRun({text:line,font:"Consolas"})]}));
        } else if(t.type==="hr")children.push(new Paragraph({thematicBreak:true}));
        else children.push(new Paragraph({heading:t.type==="heading"?levels[t.depth-1]:undefined,children:await inline([t]),spacing:{after:140}}));
    }
    return Packer.toBlob(new Document({sections:[{children}]}));
}
