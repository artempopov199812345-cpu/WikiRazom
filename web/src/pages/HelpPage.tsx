import { Accordion, Button } from "@mantine/core";
import { AppPage, PageHeader } from "../components/Common";
import { Column } from "../components/ShortcutsModal";
import { LEFT_COLUMN, rightColumn } from "../components/shortcutsHelp";
import { startOnboarding } from "../components/onboarding/events";
import { SLIDES } from "../components/onboarding/slides";
import { SlideArt } from "../components/onboarding/slideArt";
import { useAiStatus } from "../ai";
import { useAiFeature } from "../settings/SettingsProvider";

interface Question {
    id: string;
    question: string;
    answer: string;
}

/** Questions a new person asks first. Each answer matches what the interface does today. */
const QUESTIONS: Question[] = [
    {
        id: "create-page",
        question: "Як створити сторінку?",
        answer: "Відкрийте простір і натисніть «Нова сторінка». Вона з'явиться в корені простору. Підсторінку створюють на батьківській сторінці, у розділі «Підсторінки».",
    },
    {
        id: "propose",
        question: "Як запропонувати зміну?",
        answer: "Відкрийте сторінку й натисніть «Запропонувати зміну». Внесіть правки і коротко напишіть, навіщо вони. Рецензент побачить різницю з чинною версією і прийме або відхилить пропозицію.",
    },
    {
        id: "cannot-edit",
        question: "Чому я не можу редагувати?",
        answer: "Редагувати сторінку можна з правом редактора в просторі. Без нього доступна лише пропозиція зміни. Право видає адміністратор простору.",
    },
    {
        id: "comment",
        question: "Як залишити коментар до фрагмента?",
        answer: "Виділіть текст у статті. Над виділенням з'явиться кнопка «Коментувати», або натисніть Ctrl Alt M. Коментар прив'язується саме до цього фрагмента.",
    },
    {
        id: "notifications",
        question: "Як дізнатися, що мене згадали чи відповіли?",
        answer: "Дзвіночок угорі показує згадки, відповіді, запити на ознайомлення й зміни на сторінках, за якими ви стежите. Стеження вмикається саме, коли ви створюєте, редагуєте чи коментуєте сторінку; кнопка з оком у панелі дій вмикає і вимикає його вручну. Які з них надсилати листом, обирають на сторінці сповіщень.",
    },
    {
        id: "favorite",
        question: "Як позначити сторінку обраною?",
        answer: "Натисніть зірку в панелі дій сторінки. Сторінка з'явиться в розділі «Обране» бічної панелі та на головній.",
    },
    {
        id: "stale",
        question: "Що таке актуалізація?",
        answer: "Сторінка може мати строк перевірки. Коли строк минає, вона потрапляє до розділу «Актуалізація». Автор або редактор переглядає її й позначає як перевірену.",
    },
    {
        id: "agents",
        question: "Як працюють агенти?",
        answer: "AI-агенти працюють за токенами, а не за вашим входом. Вони пишуть чернетки й пропозиції змін, коментують і читають сторінки в межах виданих прав. Їхні дії позначені значком робота.",
    },
    {
        id: "drafts",
        question: "Де мої чернетки?",
        answer: "Ваші чернетки є на головній, у блоці «Мої чернетки». Поки ви редагуєте сторінку, текст також зберігається в цьому браузері, тож перезавантаження його не стирає.",
    },
];

/** Reference page: the same six topics as the slides, the keyboard shortcuts, and the questions people ask first. */
export function HelpPage() {
    // The palette takes Tab for the AI only when both flags are on (SearchModal). The help lists the AI row the same way.
    const aiStatusOn = useAiStatus().enabled;
    const aiPalette = useAiFeature("featurePalette");
    const aiEnabled = aiStatusOn && aiPalette;

    return (
        <AppPage>
            <PageHeader
                title="Як користуватися"
                description="Коротко про те, де що лежить, як шукати, змінювати й пропонувати зміни, і що означають підказки в інтерфейсі."
                actions={
                    <>
                        <Button variant="default" onClick={() => startOnboarding("slides")}>
                            Пройти екскурсію знову
                        </Button>
                        <Button onClick={() => startOnboarding("tour")}>Показати інтерфейс</Button>
                    </>
                }
            />

            <section className="help-section" aria-labelledby="help-topics-title">
                <h2 id="help-topics-title" className="help-section-title">
                    Основні теми
                </h2>
                <div className="help-topics">
                    {SLIDES.map((slide) => (
                        <article key={slide.art} className="help-topic">
                            <div className="help-topic-art">
                                <SlideArt art={slide.art} size={112} />
                            </div>
                            <h3 className="help-topic-title">{slide.title}</h3>
                            {slide.text.map((paragraph) => (
                                <p key={paragraph} className="help-topic-text">
                                    {paragraph}
                                </p>
                            ))}
                        </article>
                    ))}
                </div>
            </section>

            <section className="help-section" aria-labelledby="help-keys-title">
                <h2 id="help-keys-title" className="help-section-title">
                    Комбінації клавіш
                </h2>
                <div className="help-keys">
                    <Column groups={LEFT_COLUMN} />
                    <Column groups={rightColumn(aiEnabled)} />
                </div>
            </section>

            <section className="help-section" aria-labelledby="help-faq-title">
                <h2 id="help-faq-title" className="help-section-title">
                    Часті запитання
                </h2>
                <Accordion className="help-faq" variant="separated" chevronPosition="right" radius="md">
                    {QUESTIONS.map((item) => (
                        <Accordion.Item key={item.id} value={item.id}>
                            <Accordion.Control>{item.question}</Accordion.Control>
                            <Accordion.Panel>{item.answer}</Accordion.Panel>
                        </Accordion.Item>
                    ))}
                </Accordion>
            </section>
            <p>
                <a href="https://github.com/artempopov199812345-cpu/WikiRazom" target="_blank" rel="noopener noreferrer">
                    WikiRazom · AGPL-3.0 · GitHub
                </a>
            </p>
        </AppPage>
    );
}
