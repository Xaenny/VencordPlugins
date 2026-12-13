/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./style.css";

import ErrorBoundary from "@components/ErrorBoundary";
import { Heading } from "@components/Heading";
import { DeleteIcon, PencilIcon } from "@components/Icons";
import { findCssClassesLazy } from "@webpack";
import { ExpressionPickerStore, openModal, TextArea, TextInput, useCallback, useEffect, useMemo, useRef, useState } from "@webpack/common";
import { RenderModalProps } from "@vencord/discord-types";

import { findComponentSafely, lazyResolve, useResizeObserver, useVirtualizedMasonry } from "../FavoriteMedia/utils";
import { SafeModal } from "./modal";
import { settings } from "./settings";
import { addSavedText, getPasteCount, getSavedTexts, incrementPasteCount, makeDefaultName, removeSavedText, SavedText, setPasteCount, updateSavedText } from "./storage";

interface ManaSearchBarProps {
    autoFocus?: boolean;
    placeholder?: string;
    query?: string;
    onChange?: (query: string) => void;
    onClear?: () => void;
}

/*
 * Resolved lazily and defensively: a stale lookup must not throw during render (that crashes
 * Discord). Each candidate also has to be narrow enough to pick only a bar we can drive - see the
 * same lookup in FavoriteMedia/components.tsx for what a loose one did to the Image tab.
 */
const getManaSearchBar = lazyResolve("the search bar", () => findComponentSafely<ManaSearchBarProps>("the search bar", [
    // Discord's plain search input - the leaf that every picker's search bar wraps, so it is the one
    // already loaded whenever a picker is open. role="searchbox" is a string literal and `clearable`
    // a prop name, so both survive minification.
    ["role:\"searchbox\"", "clearable:"],
    // The analytics wrapper around that leaf, for a build where the leaf stops matching.
    ["focusProps:{offset:{top:2,bottom:2,left:4,right:4}}"]
]));

const ScrollerClasses = findCssClassesLazy("thin", "scrollerBase", "fade");
const GifPickerClasses = findCssClassesLazy("endContainer");

/** findCssClassesLazy returns a proxy that throws when the class module is gone - never let that escape. */
function css(classes: unknown, name: string): string {
    try {
        return (classes as Record<string, string> | undefined)?.[name] ?? "";
    } catch {
        return "";
    }
}

function FallbackSearchBar(props: ManaSearchBarProps) {
    return (
        <input
            className="vc-saved-texts-fallback-search"
            type="text"
            autoFocus={props.autoFocus}
            placeholder={props.placeholder}
            value={props.query ?? ""}
            onChange={e => props.onChange?.(e.currentTarget.value)}
        />
    );
}

/** Wrapped so a wrong match degrades to the input above instead of taking the Texts tab down. */
const ManaSearchBar = ErrorBoundary.wrap(function ManaSearchBar(props: ManaSearchBarProps) {
    const Component = getManaSearchBar();
    if (!Component) return <FallbackSearchBar {...props} />;

    return <Component {...props} />;
}, { fallback: ({ wrappedProps }) => <FallbackSearchBar {...wrappedProps} /> });

const TEXT_GUTTER = 12;
const TEXT_END_CONTAINER_HEIGHT = 80;
const MIN_CARD_HEIGHT = 120;

export function truncatePreview(text: string, limit: number) {
    if (limit <= 0) return "";
    if (text.length <= limit) return text;
    return text.slice(0, limit).trimEnd() + "…";
}

function estimateTextHeight(name: string, preview: string, colWidth: number, showPasteCount: boolean) {
    const charsPerLine = Math.max(16, Math.floor(colWidth / 7.5));
    const nameLines = Math.min(2, Math.ceil(name.length / charsPerLine) || 1);
    const previewLines = Math.min(16, Math.ceil(preview.length / charsPerLine) || 1);

    const padding = 28;
    const nameHeight = nameLines * 20;
    const previewHeight = previewLines * 17;
    const counterHeight = showPasteCount ? 22 : 0;

    return Math.max(MIN_CARD_HEIGHT, padding + nameHeight + previewHeight + counterHeight + 8);
}

function computeTextLayout(items: SavedText[], containerWidth: number, previewCharLimit: number, showPasteCount: boolean) {
    const cols = Math.max(2, Math.round(containerWidth / 230));
    const colWidth = (containerWidth - TEXT_GUTTER * (cols + 1)) / cols;
    const colTops = Array<number>(cols).fill(TEXT_GUTTER);

    return items.map(item => {
        const preview = truncatePreview(item.text, previewCharLimit);
        const col = colTops.indexOf(Math.min(...colTops));
        const itemHeight = estimateTextHeight(item.name, preview, colWidth, showPasteCount);
        const layout = {
            left: TEXT_GUTTER + col * (colWidth + TEXT_GUTTER),
            top: colTops[col],
            width: colWidth,
            height: itemHeight,
        };
        colTops[col] += itemHeight + TEXT_GUTTER;
        return layout;
    });
}

function EditTextModal({
    item,
    initialText,
    onSaved,
    ...props
}: RenderModalProps & {
    item?: SavedText;
    initialText?: string;
    onSaved?: () => void;
}) {
    const [name, setName] = useState(item?.name ?? (initialText ? makeDefaultName(initialText) : ""));
    const [text, setText] = useState(item?.text ?? initialText ?? "");

    return (
        <SafeModal
            {...props}
            title={item ? "Edit Saved Text" : "Add Saved Text"}
            actions={[
                {
                    text: item ? "Save" : "Add",
                    variant: "primary",
                    disabled: !text.trim(),
                    onClick: async () => {
                        if (item) {
                            await updateSavedText(item.id, { name: name.trim() || item.name, text: text.trim() });
                        } else {
                            await addSavedText(name, text.trim());
                        }
                        onSaved?.();
                        props.onClose();
                    }
                },
                {
                    text: "Cancel",
                    variant: "secondary",
                    onClick: props.onClose
                }
            ]}
        >
            <section>
                <Heading>Name</Heading>
                <TextInput value={name} onChange={setName} placeholder="Label for this text" />
            </section>
            <section>
                <Heading>Text</Heading>
                <div className="vc-saved-texts-editor">
                    <TextArea
                        value={text}
                        onChange={setText}
                        placeholder="Text content"
                        autosize
                        rows={14}
                    />
                </div>
            </section>
        </SafeModal>
    );
}

export function openEditTextModal(item?: SavedText, onSaved?: () => void, initialText?: string) {
    // The boundary has to sit outside the modal, not inside it: a stale lookup in the chrome is what
    // takes the client down rather than just the modal.
    openModal(props => (
        <ErrorBoundary>
            <EditTextModal {...props} item={item} initialText={initialText} onSaved={() => onSaved?.()} />
        </ErrorBoundary>
    ));
}

function EditPasteCountModal({
    item,
    onSaved,
    ...props
}: RenderModalProps & {
    item: SavedText;
    onSaved?: () => void;
}) {
    const [count, setCount] = useState(String(getPasteCount(item)));

    return (
        <SafeModal
            {...props}
            title="Edit Paste Count"
            actions={[
                {
                    text: "Save",
                    variant: "primary",
                    onClick: async () => {
                        const parsed = Number.parseInt(count, 10);
                        await setPasteCount(item.id, Number.isFinite(parsed) ? parsed : 0);
                        onSaved?.();
                        props.onClose();
                    }
                },
                {
                    text: "Cancel",
                    variant: "secondary",
                    onClick: props.onClose
                }
            ]}
        >
            <section>
                <Heading>Paste count</Heading>
                <TextInput
                    value={count}
                    onChange={value => setCount(value.replace(/\D/g, ""))}
                    placeholder="0"
                />
            </section>
        </SafeModal>
    );
}

function openEditPasteCountModal(item: SavedText, onSaved?: () => void) {
    openModal(props => (
        <ErrorBoundary>
            <EditPasteCountModal {...props} item={item} onSaved={() => onSaved?.()} />
        </ErrorBoundary>
    ));
}

function TextCard({
    item,
    layout,
    previewCharLimit,
    showPasteCount,
    allowEditPasteCount,
    onSelect,
    onEdit,
    onDelete,
    onEditPasteCount,
}: {
    item: SavedText;
    layout: { left: number; top: number; width: number; height: number; };
    previewCharLimit: number;
    showPasteCount: boolean;
    allowEditPasteCount: boolean;
    onSelect: (item: SavedText) => void;
    onEdit: (item: SavedText) => void;
    onDelete: (item: SavedText) => void;
    onEditPasteCount: (item: SavedText) => void;
}) {
    const preview = truncatePreview(item.text, previewCharLimit);
    const title = item.name.trim() || makeDefaultName(item.text);
    const pasteCount = getPasteCount(item);

    return (
        <div
            className="vc-saved-texts-card"
            role="button"
            tabIndex={0}
            style={{
                position: "absolute",
                left: layout.left,
                top: layout.top,
                width: layout.width,
                height: layout.height,
            }}
            onClick={() => onSelect(item)}
            onKeyDown={e => {
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelect(item);
                }
            }}
        >
            <div className="vc-saved-texts-card-body">
                <div className="vc-saved-texts-card-name">{title}</div>
                <div className="vc-saved-texts-card-preview">{preview}</div>
            </div>

            {showPasteCount && (
                <div className="vc-saved-texts-card-paste-row">
                    <div className="vc-saved-texts-card-paste-count" aria-label={`Pasted ${pasteCount} times`}>
                        {pasteCount} {pasteCount === 1 ? "paste" : "pastes"}
                    </div>
                    {allowEditPasteCount && (
                        <button
                            type="button"
                            className="vc-saved-texts-paste-edit-btn"
                            aria-label={`Edit paste count for ${title}`}
                            onClick={e => {
                                e.stopPropagation();
                                onEditPasteCount(item);
                            }}
                        >
                            <PencilIcon height={12} width={12} />
                        </button>
                    )}
                </div>
            )}

            <div className="vc-saved-texts-card-actions">
                <button
                    type="button"
                    className="vc-saved-texts-action-btn"
                    aria-label={`Edit ${title}`}
                    onClick={e => {
                        e.stopPropagation();
                        onEdit(item);
                    }}
                >
                    <PencilIcon height={16} width={16} />
                </button>
                <button
                    type="button"
                    className="vc-saved-texts-action-btn danger"
                    aria-label={`Delete ${title}`}
                    onClick={e => {
                        e.stopPropagation();
                        onDelete(item);
                    }}
                >
                    <DeleteIcon height={16} width={16} />
                </button>
            </div>
        </div>
    );
}

function TextPickerInner({ onSelectItem }: { onSelectItem: (text: string) => void; }) {
    const scrollerRef = useRef<HTMLDivElement>(null);
    const [items, setItems] = useState<SavedText[]>([]);
    const [loading, setLoading] = useState(true);
    const [containerWidth, setContainerWidth] = useState(496);
    const { previewCharLimit, showPasteCount, allowEditPasteCount } = settings.use(["previewCharLimit", "showPasteCount", "allowEditPasteCount"]);

    const { query } = ExpressionPickerStore.useExpressionPickerStore(store => ({
        query: store.searchQuery as string
    }));

    const reload = async () => {
        setItems(await getSavedTexts());
        setLoading(false);
    };

    useEffect(() => {
        reload();
    }, []);

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return items;
        return items.filter(item =>
            item.name.toLowerCase().includes(q) ||
            item.text.toLowerCase().includes(q)
        );
    }, [items, query]);

    useResizeObserver(scrollerRef, ({ width }) => setContainerWidth(width), []);

    useEffect(() => {
        scrollerRef.current?.scrollTo(0, 0);
    }, [query]);

    const layout = useMemo(
        () => computeTextLayout(filtered, containerWidth, previewCharLimit, showPasteCount),
        [filtered, containerWidth, previewCharLimit, showPasteCount]
    );

    const itemsBottom = useMemo(
        () => layout.length === 0 ? TEXT_GUTTER : Math.max(...layout.map(item => item.top + item.height)) + TEXT_GUTTER,
        [layout]
    );

    const totalHeight = itemsBottom + TEXT_END_CONTAINER_HEIGHT + TEXT_GUTTER;
    const visibleIndices = useVirtualizedMasonry(scrollerRef, layout);
    const count = filtered.length;

    const handleSelect = useCallback(async (item: SavedText) => {
        await incrementPasteCount(item.id);
        setItems(prev => prev.map(entry =>
            entry.id === item.id
                ? { ...entry, pasteCount: getPasteCount(entry) + 1 }
                : entry
        ));
        onSelectItem(item.text);
    }, [onSelectItem]);

    const handleEdit = useCallback((item: SavedText) => {
        openEditTextModal(item, reload);
    }, []);

    const handleEditPasteCount = useCallback((item: SavedText) => {
        openEditPasteCountModal(item, async () => {
            setItems(await getSavedTexts());
        });
    }, []);

    const handleDelete = useCallback(async (item: SavedText) => {
        await removeSavedText(item.id);
        await reload();
    }, []);

    return (
        <div
            id="texts-picker-tab-panel"
            role="tabpanel"
            aria-labelledby="texts-picker-tab"
            className="vc-saved-texts-container"
        >
            <div className="vc-saved-texts-header">
                <div className="vc-saved-texts-search">
                    <ManaSearchBar
                        autoFocus
                        placeholder="Search saved texts"
                        query={query}
                        onChange={value => ExpressionPickerStore.setSearchQuery(value)}
                        onClear={() => ExpressionPickerStore.setSearchQuery("")}
                    />
                </div>
                <button
                    type="button"
                    className="vc-saved-texts-add-btn"
                    onClick={() => openEditTextModal(undefined, reload)}
                >
                    Add
                </button>
            </div>

            {loading ? (
                <div className="vc-saved-texts-body vc-saved-texts-empty">Loading...</div>
            ) : count === 0 ? (
                <div className="vc-saved-texts-body vc-saved-texts-empty">
                    {query.trim()
                        ? "No saved texts match your search."
                        : "No saved texts yet. Add one above or right-click a message and choose Save Text."}
                </div>
            ) : (
                <div style={{ flex: "1", minHeight: "0", display: "flex" }}>
                    <div
                        ref={scrollerRef}
                        className={`${css(ScrollerClasses, "thin")} ${css(ScrollerClasses, "scrollerBase")} ${css(ScrollerClasses, "fade")} vc-saved-texts-grid`}
                    >
                        <div className="vc-saved-texts-grid-content" style={{ height: totalHeight }}>
                            <div className="vc-saved-texts-grid-inner">
                                {visibleIndices.map(i => (
                                    <TextCard
                                        key={filtered[i].id}
                                        item={filtered[i]}
                                        layout={layout[i]}
                                        previewCharLimit={previewCharLimit}
                                        showPasteCount={showPasteCount}
                                        allowEditPasteCount={allowEditPasteCount}
                                        onSelect={handleSelect}
                                        onEdit={handleEdit}
                                        onDelete={handleDelete}
                                        onEditPasteCount={handleEditPasteCount}
                                    />
                                ))}
                            </div>
                            <div
                                style={{
                                    position: "absolute",
                                    left: 0,
                                    width: "100%",
                                    top: itemsBottom,
                                    height: TEXT_END_CONTAINER_HEIGHT + TEXT_GUTTER
                                }}
                            >
                                <div
                                    className={css(GifPickerClasses, "endContainer")}
                                    style={{
                                        position: "sticky",
                                        left: TEXT_GUTTER,
                                        width: `calc(100% - ${TEXT_GUTTER}px)`,
                                        top: 0,
                                        height: TEXT_END_CONTAINER_HEIGHT
                                    }}
                                />
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

export const TextPicker = ErrorBoundary.wrap(TextPickerInner, { noop: true });
