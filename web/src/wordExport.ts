import { mentionedPerson } from "../../server/src/content/mentions.js";
import { COLORS_DEFAULT } from "@blocknote/core";
import { Document, HeadingLevel, Paragraph, TextRun, Packer, ExternalHyperlink, ShadingType, Table, TableCell, TableRow, WidthType, ImageRun, type IRunOptions, type ParagraphChild } from "docx";
import { marked, type Token } from "marked";
import { type Colors, cssColors, type PaletteColor } from "../../server/src/content/colors.js";
import { type ImageTag, readImageTag } from "../../server/src/content/images.js";
import { groupTagged } from "../../server/src/content/inline-tags.js";

/** Tokens of an image stored as HTML (it has a width or a caption): the image, then its caption on a line of its own. */
function withImages(token:Token):(Token & Pick<ImageTag,"width">)[] {
    const image=token.type==="html"?readImageTag(token.raw):undefined;
    if(!image)return [token];
    const {url,alt,width,caption}=image;
    const text=(value:string)=>({type:"text",raw:value,text:value});
    return [{type:"image",raw:token.raw,href:url,text:alt,width},...(caption?[{type:"br",raw:""},{type:"em",raw:caption,text:caption,tokens:[text(caption)]}]:[])];
}

type RunStyle=Pick<IRunOptions,"bold"|"italics"|"underline"|"color"|"shading">;

const shading=(color:PaletteColor)=>({type:ShadingType.CLEAR,fill:COLORS_DEFAULT[color].background.slice(1)});
const colorStyle=({text,background}:Colors):RunStyle=>({...(text?{color:COLORS_DEFAULT[text].text.slice(1)}:{}),...(background?{shading:shading(background)}:{})});

/** Tokens of the inline HTML in a table cell, as the Markdown lexer would name them. */
function htmlTokens(parent:Node):Token[] {
    return Array.from(parent.childNodes,(node):Token=>{
        const text=node.textContent??"";
        if(!(node instanceof HTMLElement))return {type:"text",raw:text,text};
        const tokens=htmlTokens(node);
        switch(node.tagName){
            case "BR": return {type:"br",raw:""};
            case "STRONG": return {type:"strong",raw:text,text,tokens};
            case "EM": return {type:"em",raw:text,text,tokens};
            case "U": return {type:"underlined",raw:text,tokens};
            case "CODE": return {type:"codespan",raw:text,text};
            case "A": return {type:"link",raw:text,href:node.getAttribute("href")??"",text,tokens};
            case "SPAN": return {type:"colored",raw:text,colors:cssColors(node.getAttribute("style")??""),tokens};
            default: return {type:"text",raw:text,text,tokens};
        }
    });
}

/** A table stored as HTML, with its merged and filled cells. */
async function htmlTable(html:string):Promise<Table|undefined> {
    const table=/^<table>/.test(html)?new DOMParser().parseFromString(html,"text/html").querySelector("table"):null;
    if(!table)return undefined;
    const rows=await Promise.all(Array.from(table.rows,async row=>new TableRow({children:await Promise.all(Array.from(row.cells,async cell=>{
        const {background}=cssColors(cell.getAttribute("style")??"");
        return new TableCell({
            columnSpan:cell.colSpan,rowSpan:cell.rowSpan,
            ...(background?{shading:shading(background)}:{}),
            children:[new Paragraph({children:await inline(htmlTokens(cell),{bold:cell.tagName==="TH"})})],
        });
    }))})));
    return new Table({rows,width:{size:100,type:WidthType.PERCENTAGE}});
}

async function inline(tokens:Token[], style:RunStyle={}):Promise<ParagraphChild[]> {
    const out:ParagraphChild[]=[];
    const grouped:Token[]=groupTagged(tokens);
    for(const t of grouped.flatMap(withImages)){
        if(t.type==="colored"){
            out.push(...await inline(t.tokens ?? [],{...style,...colorStyle(t.colors as Colors)}));
        } else if(t.type==="underlined"){
            out.push(...await inline(t.tokens ?? [],{...style,underline:{}}));
        } else if(t.type==="strong"||t.type==="em"){
            out.push(...await inline(t.tokens ?? [],{...style,...(t.type==="strong"?{bold:true}:{italics:true})}));
        } else if(t.type==="link"||t.type==="image"){
            if(mentionedPerson(t.href)){out.push(new TextRun({...style,text:t.text}));continue;}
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
            out.push(new ExternalHyperlink({link:url.href,children:[new TextRun({...style,text:t.text || url.href,style:"Hyperlink"})]}));
        } else if(t.type==="br")out.push(new TextRun({break:1}));
        else if("tokens" in t && t.tokens)out.push(...await inline(t.tokens,style));
        else out.push(new TextRun({...style,text:"text" in t?t.text:t.raw,...(t.type==="codespan"?{font:"Consolas"}:{})}));
    }
    return out;
}

export async function wordExport(title:string,markdown:string){
    const children:(Paragraph|Table)[]=[new Paragraph({heading:HeadingLevel.TITLE,text:title})];
    const levels=[HeadingLevel.HEADING_1,HeadingLevel.HEADING_2,HeadingLevel.HEADING_3,HeadingLevel.HEADING_4,HeadingLevel.HEADING_5,HeadingLevel.HEADING_6];
    for(const t of marked.lexer(markdown)){
        if(t.type==="space"||t.type==="def")continue;
        const merged=t.type==="html"?await htmlTable(t.raw):undefined;
        if(merged){children.push(merged);continue;}
        if(t.type==="table"){
            const rows:TableRow[]=[];
            for(const row of [t.header,...t.rows]){
                const cells:TableCell[]=[];
                for(const cell of row)cells.push(new TableCell({children:[new Paragraph({children:await inline(cell.tokens,{bold:!rows.length})})]}));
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
