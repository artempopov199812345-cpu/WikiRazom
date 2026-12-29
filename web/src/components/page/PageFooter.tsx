import { Badge } from "@mantine/core";
import { IconCircleCheck } from "@tabler/icons-react";
import { Link } from "react-router-dom";
import { useAsync } from "../../hooks";
import { api, type PageDto } from "../../api";
import { ActorAvatar } from "../ActorAvatar";
import { isValidDate } from "../../format";
import { AcknowledgementBar } from "./AcknowledgementBar";
import { FeedbackBar } from "./FeedbackBar";
import { RelatedPages } from "./RelatedPages";
import { ArticleGraph } from "./ArticleGraph";

const verifiedDate = new Intl.DateTimeFormat("uk-UA", { day: "numeric", month: "long" });

/**
 * What follows an article in read mode: the acknowledgement, the reader's answer, the owner of the page and the pages related to it. PagePage
 * renders it only while reading (not while editing), and print hides it.
 */
export function PageFooter({ page }: { page: PageDto }) {
    const links = useAsync(() => api.pageLinks(page.id),[page.id,page.version]);
    const incoming = links.data?.filter(link => link.direction === "incoming") ?? [];
    const owner = page.owner;
    const verified = page.verifiedAt && isValidDate(page.verifiedAt) ? verifiedDate.format(new Date(page.verifiedAt)) : null;

    return (
        <div className="page-footer">
            <AcknowledgementBar pageId={page.id} version={page.version} loaded={page} />
            <FeedbackBar pageId={page.id} />

            {owner && (
                <div className="page-owner">
                    <ActorAvatar actor={owner} size="lg" tooltip={null} />
                    <div className="page-owner-text">
                        <span className="page-owner-name">{owner.name}</span>
                        <span className="page-owner-role">Власник сторінки</span>
                    </div>
                    {verified && (
                        <Badge className="page-owner-verified" color="green" variant="light" size="sm" leftSection={<IconCircleCheck size={14} stroke={1.8} />}>
                            Перевірено {verified}
                        </Badge>
                    )}
                </div>
            )}

            {incoming.length > 0 && <details className="page-backlinks">
                <summary>На цю сторінку посилаються · {incoming.length}</summary>
                {incoming.map(item => <Link key={item.id} to={`/p/${encodeURIComponent(item.id)}`}>{item.title}</Link>)}
            </details>}
            <RelatedPages pageId={page.id} />
            <ArticleGraph pageId={page.id} title={page.title} />
        </div>
    );
}
