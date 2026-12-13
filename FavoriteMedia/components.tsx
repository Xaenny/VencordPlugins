/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Text } from "@components/Text";
import { findCssClassesLazy } from "@webpack";
import { ChannelStore, ExpressionPickerStore, ListScrollerThin, lodash, PermissionsBits, PermissionStore, React, useCallback, useEffect, useMemo, useRef, useState, useStateFromStores } from "@webpack/common";
import { ComponentProps, ComponentType, ReactNode, Ref } from "react";

import { EmbedContext } from ".";
import { SignedUrlsStore } from "./stores";
import { AttachmentsComponentProps, CustomItemFormat, FavoriteButtonProps, FavouriteItemFormat, FilePickerItemProps, FilePickerProps, FullEmbed, FullMessageAttachment, ManaSearchBarProps, ScrollerBaseRef } from "./types";
import { cl, defs, findComponentSafely, hasPermission, isAnimatedMedia, isDirectVideoFile, lazyResolve, logger, markExternalVideoSrc, markStaticImageSrc, sendAttachment, stripExternalVideoMarker, useFavourites, useImageFavourites, useListScroller, useResizeObserver, useVirtualizedMasonry, useVideoFavourites } from "./utils";

/*
 * Each entry is a list of code fragments that must all appear in the component, tried in order.
 *
 * Every candidate has to be narrow enough to pick only a search bar we can actually drive. A loose
 * one is worse than no fallback at all: ["onClear:", "query:", "inputProps:"] used to be the last
 * resort here, and it matched four modules - three of them the pickers' own store-driven bars, which
 * read `props.store.useStore(...)`. find() takes the lowest module id, which was one of those, so
 * the Image tab rendered a bar we pass no store to and died on `undefined.useStore`.
 */
const getManaSearchBar = lazyResolve("the search bar", () => findComponentSafely<ManaSearchBarProps>("the search bar", [
    // Discord's plain search input - the leaf that every picker's search bar wraps, so it is the one
    // already loaded whenever a picker is open. role="searchbox" is a string literal and `clearable`
    // a prop name, so both survive minification.
    ["role:\"searchbox\"", "clearable:"],
    // The analytics wrapper around that leaf, for a build where the leaf stops matching.
    ["focusProps:{offset:{top:2,bottom:2,left:4,right:4}}"]
]));

const getFavoriteButton = lazyResolve("the favourite button", () => findComponentSafely<FavoriteButtonProps>("the favourite button", [
    // Its two tooltip strings - intl keys survive minification entirely, so this is the sturdiest anchor
    ["#{intl::GIF_TOOLTIP_ADD_TO_FAVORITES}"],
    ["#{intl::GIF_TOOLTIP_REMOVE_FROM_FAVORITES}"],
    // The action it dispatches, plus a prop name. Both survive minification
    ["gifSrc:", "FAVORITE_GIF"],
    // Last resort, anchored on the icon the button actually renders. StarOutlineIcon is a real
    // export name rather than a minified local, so it survives a re-minify, and it says far more
    // about what this component is than another bag of generic property names would.
    ["StarOutlineIcon", "gifSrc:"]
]));

const getSendIcon = lazyResolve("the send icon", () => findComponentSafely("the send icon", [
    ["M6.6 10.02 14 11.4a.6.6"]
]));

const Classes = findCssClassesLazy("gifFavoriteButton", "ctaButtonContainer");
const ScrollerClasses = findCssClassesLazy("thin", "scrollerBase", "fade");
const GifPickerClasses = findCssClassesLazy("result", "endContainer");

/** findCssClassesLazy returns a proxy that throws when the class module is gone - never let that escape. */
function css(classes: unknown, name: string): string {
    try {
        return (classes as Record<string, string> | undefined)?.[name] ?? "";
    } catch {
        return "";
    }
}

/** Discord's star button, or nothing at all if this build no longer exposes it. */
const FavoriteButton = ErrorBoundary.wrap(function FavoriteButton(props: FavoriteButtonProps) {
    const Component = getFavoriteButton();
    if (!Component) return null;

    return <Component {...props} />;
}, { noop: true });

function FallbackSearchBar(props: ManaSearchBarProps) {
    return (
        <input
            className={cl("fallback-search")}
            type="text"
            autoFocus={props.autoFocus}
            placeholder={props.placeholder}
            value={props.query ?? ""}
            onChange={e => (props.onChange as ((value: string) => void) | undefined)?.(e.currentTarget.value)}
        />
    );
}

/*
 * The boundary is the point. A lookup that finds nothing already degrades to the input below, but a
 * lookup that finds the *wrong* component did not degrade at all - it threw from Discord's render
 * and took the whole tab down with it. Catching here turns any future mismatch back into a plainer
 * search box, whatever shape the wrong component expects.
 */
const ManaSearchBar = ErrorBoundary.wrap(function ManaSearchBar(props: ManaSearchBarProps) {
    const Component = getManaSearchBar();
    if (!Component) return <FallbackSearchBar {...props} />;

    return <Component {...props} />;
}, { fallback: ({ wrappedProps }) => <FallbackSearchBar {...wrappedProps} /> });

function SendIcon(props: { size?: string; color?: string; }) {
    const Component = getSendIcon();
    if (Component) return <Component {...props} />;

    return (
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
            <path fill="currentColor" d="M2.3 21.4 22 12 2.3 2.6 2 9.5l14 2.5-14 2.5z" />
        </svg>
    );
}

const ListScroller = ListScrollerThin as ComponentType<
    Omit<ComponentProps<typeof ListScrollerThin>, "rowHeight" | "ref"> & {
        rowHeight?: number | ((section: number, row: number) => number);
        ref?: Ref<ScrollerBaseRef>;
    }
>;

function formatFileSize(bytes: number) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AttachmentPreview({ attachment }: AttachmentsComponentProps) {
    const url = attachment.url || attachment.proxy_url;
    const isVideo = attachment.content_type?.startsWith("video/") || isDirectVideoFile(url);

    if (isVideo && url) {
        return (
            <div className={cl("simple-preview", "video")}>
                <video
                    src={url}
                    controls
                    muted
                    playsInline
                    preload="metadata"
                    className={cl("simple-preview-video")}
                />
            </div>
        );
    }

    return (
        <div className={cl("simple-preview", "file")}>
            <div className={cl("simple-preview-icon")} aria-hidden="true">
                <svg width="36" height="36" viewBox="0 0 24 24" fill="currentColor">
                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 2 5 5h-5V4z" />
                </svg>
            </div>
            <div className={cl("simple-preview-meta")}>
                <Text className={cl("simple-preview-name")}>{attachment.filename || "file"}</Text>
                <Text className={cl("simple-preview-size")}>{formatFileSize(attachment.size ?? 0)}</Text>
                {attachment.title && (
                    <Text className={cl("simple-preview-description")}>{attachment.title}</Text>
                )}
            </div>
        </div>
    );
}

function FilePickerInner({ onSelectItem }: FilePickerProps) {
    const listRef = useRef<ScrollerBaseRef>(null);

    const { channelId, query } = ExpressionPickerStore.useExpressionPickerStore(store => ({
        channelId: store.activeChannelId as string,
        query: store.searchQuery
    }));

    const channel = useStateFromStores([ChannelStore], () => ChannelStore.getChannel(channelId), [channelId]);

    const favs = useFavourites(CustomItemFormat.ATTACHMENT, query);
    const count = useMemo(() => (favs ? Object.keys(favs).length : 0), [favs]);

    const [rowHeights, handleResize] = useListScroller();

    const handleSubmit = useCallback((url: string) => onSelectItem({ url }), []);

    const renderRow = (row: number) => {
        const item = favs?.[row];
        if (!item) return null;

        return (
            <FilePickerItem
                key={item.url}
                url={item.url}
                file={item.data}
                channel={channel}
                reducePadding={row !== count - 1}
                onResize={handleResize}
                onSubmit={handleSubmit}
            />
        );
    };

    useEffect(() => void listRef.current?.scrollToTop(), [query]);

    return (
        <div id="files-picker-tab-panel" role="tabpanel" aria-labelledby="files-picker-tab" className={cl("container")}>
            <div className={cl("container-header")}>
                <ManaSearchBar
                    autoFocus
                    placeholder="Search files"
                    query={query}
                    onChange={query => ExpressionPickerStore.setSearchQuery(query)}
                    onClear={() => ExpressionPickerStore.setSearchQuery("")}
                />
            </div>
            {count > 0 ? (
                <div className={cl("container-body")}>
                    <ListScroller
                        ref={listRef}
                        sections={[count]}
                        sectionHeight={0}
                        rowHeight={(_, row) => (favs?.[row] && rowHeights.get(favs[row].url)) ?? 100}
                        renderSection={() => null}
                        renderRow={({ row }) => renderRow(row)}
                    />
                </div>
            ) : (
                <div className={cl("container-body", "container-info")} inert>
                    {query.trim() ? <EmptyList /> : <Demo />}
                </div>
            )}
        </div>
    );
}

const IMAGE_GUTTER = 12;

function computeImageLayout(items: { width: number; height: number; }[], containerWidth: number) {
    // Discord's GIF tab uses absolute positioning for its grid rather than CSS columns
    // column count and item dimensions were reverse-engineered from the DOM. Items are placed into whichever
    // column has the smallest accumulated height matching Discord's "shortest-column-first" logic
    const cols = Math.max(2, Math.round(containerWidth / 230));
    const colWidth = (containerWidth - IMAGE_GUTTER * (cols + 1)) / cols;
    const colTops = Array<number>(cols).fill(IMAGE_GUTTER);

    return items.map(item => {
        const col = colTops.indexOf(Math.min(...colTops));
        const mediaWidth = item.width > 0 ? item.width : 16;
        const mediaHeight = item.height > 0 ? item.height : 9;
        const itemHeight = Math.round((mediaHeight / mediaWidth) * colWidth);
        const layout = {
            left: IMAGE_GUTTER + col * (colWidth + IMAGE_GUTTER),
            top: colTops[col],
            width: colWidth,
            height: itemHeight,
        };
        colTops[col] += itemHeight + IMAGE_GUTTER;
        return layout;
    });
}

function ImagePickerInner({ onSelectItem }: FilePickerProps) {
    const { query } = ExpressionPickerStore.useExpressionPickerStore(store => ({
        query: store.searchQuery
    }));

    const favs = useImageFavourites(query);
    const count = useMemo(() => favs?.length ?? 0, [favs]);

    const handleSubmit = useCallback((url: string) => onSelectItem({ url }), []);

    const scrollerRef = useRef<HTMLDivElement>(null);
    const [containerWidth, setContainerWidth] = useState(496);
    useResizeObserver(scrollerRef, ({ width }) => setContainerWidth(width), []);

    useEffect(() => { scrollerRef.current?.scrollTo(0, 0); }, [query]);

    const layout = useMemo(
        () => (favs ? computeImageLayout(favs, containerWidth) : []),
        [favs, containerWidth]
    );

    const IMAGE_END_CONTAINER_HEIGHT = 220;

    const itemsBottom = useMemo(
        () => layout.length === 0 ? IMAGE_GUTTER : Math.max(...layout.map(item => item.top + item.height)) + IMAGE_GUTTER,
        [layout]
    );

    const totalHeight = itemsBottom + IMAGE_END_CONTAINER_HEIGHT + IMAGE_GUTTER;

    const visibleIndices = useVirtualizedMasonry(scrollerRef, layout);

    return (
        <div id="image-picker-tab-panel" role="tabpanel" aria-labelledby="image-picker-tab" className={cl("container")}>
            <div className={cl("container-header")}>
                <ManaSearchBar
                    autoFocus
                    placeholder="Search images"
                    query={query}
                    onChange={query => ExpressionPickerStore.setSearchQuery(query)}
                    onClear={() => ExpressionPickerStore.setSearchQuery("")}
                />
            </div>
            {count > 0 ? (
                <div style={{ flex: "1", minHeight: "0", display: "flex" }}>
                    <div ref={scrollerRef} className={`${css(ScrollerClasses, "thin")} ${css(ScrollerClasses, "scrollerBase")} ${css(ScrollerClasses, "fade")} ${cl("image-results")}`}>
                        <div className={cl("image-content")} style={{ height: totalHeight }}>
                            <div className={cl("image-inner")}>
                                {visibleIndices.map(i => (
                                    <ImagePickerItem
                                        key={favs![i].url}
                                        url={favs![i].url}
                                        src={favs![i].src}
                                        width={favs![i].width}
                                        height={favs![i].height}
                                        layout={layout[i]}
                                        onSubmit={handleSubmit}
                                    />
                                ))}
                            </div>
                            <div style={{ position: "absolute", left: 0, width: "100%", top: itemsBottom, height: IMAGE_END_CONTAINER_HEIGHT + IMAGE_GUTTER }}>
                                <div className={css(GifPickerClasses, "endContainer")} style={{ position: "sticky", left: IMAGE_GUTTER, width: `calc(100% - ${IMAGE_GUTTER}px)`, top: 0, height: IMAGE_END_CONTAINER_HEIGHT }} />
                            </div>
                        </div>
                    </div>
                </div>
            ) : (
                <div className={cl("container-body", "container-info")} inert>
                    <Text className={cl("info-text")}>No images match your search.</Text>
                </div>
            )}
        </div>
    );
}

function VideoPickerInner({ onSelectItem }: FilePickerProps) {
    const { query } = ExpressionPickerStore.useExpressionPickerStore(store => ({
        query: store.searchQuery
    }));

    const favs = useVideoFavourites(query);
    const count = useMemo(() => favs?.length ?? 0, [favs]);

    const handleSubmit = useCallback((url: string) => onSelectItem({ url }), []);

    const scrollerRef = useRef<HTMLDivElement>(null);
    const [containerWidth, setContainerWidth] = useState(496);
    useResizeObserver(scrollerRef, ({ width }) => setContainerWidth(width), []);

    useEffect(() => { scrollerRef.current?.scrollTo(0, 0); }, [query]);

    const layout = useMemo(
        () => (favs ? computeImageLayout(favs, containerWidth) : []),
        [favs, containerWidth]
    );

    const VIDEO_END_CONTAINER_HEIGHT = 220;

    const itemsBottom = useMemo(
        () => layout.length === 0 ? IMAGE_GUTTER : Math.max(...layout.map(item => item.top + item.height)) + IMAGE_GUTTER,
        [layout]
    );

    const totalHeight = itemsBottom + VIDEO_END_CONTAINER_HEIGHT + IMAGE_GUTTER;

    const visibleIndices = useVirtualizedMasonry(scrollerRef, layout);

    return (
        <div id="video-picker-tab-panel" role="tabpanel" aria-labelledby="video-picker-tab" className={cl("container")}>
            <div className={cl("container-header")}>
                <ManaSearchBar
                    autoFocus
                    placeholder="Search videos"
                    query={query}
                    onChange={query => ExpressionPickerStore.setSearchQuery(query)}
                    onClear={() => ExpressionPickerStore.setSearchQuery("")}
                />
            </div>
            {count > 0 ? (
                <div style={{ flex: "1", minHeight: "0", display: "flex" }}>
                    <div ref={scrollerRef} className={`${css(ScrollerClasses, "thin")} ${css(ScrollerClasses, "scrollerBase")} ${css(ScrollerClasses, "fade")} ${cl("image-results")}`}>
                        <div className={cl("image-content")} style={{ height: totalHeight }}>
                            <div className={cl("image-inner")}>
                                {visibleIndices.map(i => (
                                    <VideoPickerItem
                                        key={favs![i].url}
                                        url={favs![i].url}
                                        src={favs![i].src}
                                        width={favs![i].width}
                                        height={favs![i].height}
                                        layout={layout[i]}
                                        onSubmit={handleSubmit}
                                    />
                                ))}
                            </div>
                            <div style={{ position: "absolute", left: 0, width: "100%", top: itemsBottom, height: VIDEO_END_CONTAINER_HEIGHT + IMAGE_GUTTER }}>
                                <div className={css(GifPickerClasses, "endContainer")} style={{ position: "sticky", left: IMAGE_GUTTER, width: `calc(100% - ${IMAGE_GUTTER}px)`, top: 0, height: VIDEO_END_CONTAINER_HEIGHT }} />
                            </div>
                        </div>
                    </div>
                </div>
            ) : (
                <div className={cl("container-body", "container-info")} inert>
                    <Text className={cl("info-text")}>No videos match your search.</Text>
                </div>
            )}
        </div>
    );
}

function EmptyList() {
    return <Text className={cl("info-text")}>No files match your search.</Text>;
}

const demoAttachment: FullMessageAttachment = {
    id: "1",
    filename: "file",
    content_type: "application/octet-stream",
    size: 123 * 1024,
    spoiler: false,
    url: "",
    proxy_url: ""
};

function Demo() {
    return (
        <>
            <div className={cl("attachment-container", "demo", "first")}>
                <AttachmentPreview attachment={demoAttachment} />
                <FavoriteButton
                    className={cl("demo-favourite-button")}
                    url="https://example.org"
                    src="https://example.org"
                    width={100}
                    height={100}
                    format={FavouriteItemFormat.NONE}
                />
            </div>
            <Text className={cl("info-text")}>
                Click the star to favourite a file.
                <br />
                Favourite files will show up here!
            </Text>
        </>
    );
}

export function FilePickerItem({ url, file, channel, onResize, onSubmit, reducePadding }: FilePickerItemProps) {
    const [isFetching, setIsFetching] = useState(false);

    const ref = useRef<HTMLDivElement>(null);
    useResizeObserver(ref, ({ height }) => onResize(url, height), [onResize, url]);

    const attachment = useStateFromStores(
        [SignedUrlsStore],
        () => ({ ...file, url: SignedUrlsStore.get(file.url), proxy_url: SignedUrlsStore.get(file.proxy_url) }),
        [file],
        lodash.isEqual
    ) as FullMessageAttachment;

    const { canAttachFiles, canSendMessages } = useStateFromStores(
        [PermissionStore],
        () => ({
            canAttachFiles: hasPermission(PermissionsBits.ATTACH_FILES, channel),
            canSendMessages: hasPermission(PermissionsBits.SEND_MESSAGES, channel)
        }),
        [channel]
    );

    const handleClick = useMemo(() => {
        switch (true) {
            case canAttachFiles:
                return async () => {
                    setIsFetching(true);
                    await sendAttachment(attachment, channel!);
                    ExpressionPickerStore.closeExpressionPicker();
                    setIsFetching(false);
                };
            case canSendMessages:
                return () => onSubmit(url);
            default:
                return null;
        }
    }, [attachment, canAttachFiles, canSendMessages, channel, url]);

    return (
        <div ref={ref} className={cl("attachment-container", reducePadding && "reduced-padding")}>
            <AttachmentPreview attachment={attachment} />
            {handleClick && (
                <Button onClick={handleClick} variant="secondary" disabled={isFetching}>
                    <SendIcon size="refresh_sm" color="currentColor" />
                </Button>
            )}
        </div>
    );
}

export function ImagePickerItem({ url, src, width, height, layout, onSubmit }: { url: string; src: string; width: number; height: number; layout?: { left: number; top: number; width: number; height: number; }; onSubmit: (url: string) => void; }) {
    useEffect(() => {
        SignedUrlsStore.addSigned(url);
        SignedUrlsStore.addSigned(src);
    }, [url, src]);

    const resolvedSrc = useStateFromStores(
        [SignedUrlsStore],
        () => SignedUrlsStore.get(src) ?? SignedUrlsStore.get(url) ?? src,
        [src, url]
    );

    const [loaded, setLoaded] = useState(false);

    return (
        <div
            className={`${css(GifPickerClasses, "result")} ${cl("image-result")}`}
            role="button"
            tabIndex={-1}
            style={layout ? { position: "absolute", left: layout.left, top: layout.top, width: layout.width, height: layout.height } : undefined}
            onClick={() => onSubmit(url)}
        >
            {!loaded && <div className={cl("image-placeholder")} />}
            <img src={resolvedSrc} alt="" className={cl("image-gif")} draggable={false} onLoad={() => setLoaded(true)} />
            <FavoriteButton
                className={`${css(Classes, "gifFavoriteButton")} ${cl("image-fav-button")}`}
                format={FavouriteItemFormat.IMAGE}
                url={url}
                src={resolvedSrc}
                width={width}
                height={height}
            />
        </div>
    );
}

export function VideoPickerItem({ url, src, width, height, layout, onSubmit }: { url: string; src: string; width: number; height: number; layout?: { left: number; top: number; width: number; height: number; }; onSubmit: (url: string) => void; }) {
    useEffect(() => {
        SignedUrlsStore.addSigned(url);
        SignedUrlsStore.addSigned(src);
    }, [url, src]);

    const resolvedSrc = useStateFromStores(
        [SignedUrlsStore],
        () => SignedUrlsStore.get(src) ?? SignedUrlsStore.get(url) ?? src,
        [src, url]
    );

    const cleanResolvedSrc = stripExternalVideoMarker(resolvedSrc);
    const isDirectVideo = [cleanResolvedSrc, url].some(isDirectVideoFile);

    const signedUrl = useStateFromStores(
        [SignedUrlsStore],
        () => SignedUrlsStore.get(url) ?? url,
        [url]
    );

    const [loaded, setLoaded] = useState(false);

    return (
        <div
            className={`${css(GifPickerClasses, "result")} ${cl("image-result", isDirectVideo && "video-result")}`}
            role={isDirectVideo ? undefined : "button"}
            tabIndex={isDirectVideo ? undefined : -1}
            style={layout ? { position: "absolute", left: layout.left, top: layout.top, width: layout.width, height: layout.height } : undefined}
            onClick={isDirectVideo ? undefined : () => onSubmit(url)}
        >
            {!loaded && <div className={cl("image-placeholder")} />}
            {isDirectVideo ? (
                <>
                    <video
                        src={signedUrl}
                        controls
                        muted
                        playsInline
                        preload="metadata"
                        className={cl("simple-preview-video")}
                        onLoadedData={() => setLoaded(true)}
                    />
                    <button
                        type="button"
                        className={cl("video-send-btn")}
                        aria-label="Insert video link"
                        onClick={e => {
                            e.stopPropagation();
                            onSubmit(url);
                        }}
                    >
                        <SendIcon size="refresh_sm" color="currentColor" />
                    </button>
                    {/* Same star as the thumbnail branch below. Without it a video that plays inline
                        could be favourited from a message but never unfavourited from this tab. */}
                    <FavoriteButton
                        className={`${css(Classes, "gifFavoriteButton")} ${cl("image-fav-button")}`}
                        format={FavouriteItemFormat.VIDEO}
                        url={url}
                        src={cleanResolvedSrc}
                        width={width}
                        height={height}
                    />
                </>
            ) : (
                <>
                    <img src={cleanResolvedSrc} alt="" className={cl("image-gif")} draggable={false} onLoad={() => setLoaded(true)} />
                    <FavoriteButton
                        className={`${css(Classes, "gifFavoriteButton")} ${cl("image-fav-button")}`}
                        format={FavouriteItemFormat.VIDEO}
                        url={url}
                        src={cleanResolvedSrc}
                        width={width}
                        height={height}
                    />
                </>
            )}
        </div>
    );
}

/**
 * Props Discord hands its media components (image, video and file card). Attachments are rendered
 * by the same components as embeds but carry no embed context, so for them these props are the only
 * place the media's url and dimensions live.
 */
interface MediaComponentProps {
    src?: string;
    original?: string;
    url?: string;
    downloadUrl?: string;
    poster?: string;
    width?: number;
    height?: number;
    srcIsAnimated?: boolean;
    fileName?: string;
    fileSize?: number;
    mimeType?: string;
    contentType?: string;
    downloadContentType?: string;
}

const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|avif|bmp|tiff?)$/i;

/*
 * Which image of a multi-image embed an accessory belongs to.
 *
 * This used to be a map index, threaded down through a React context by a patch. Discord has rebuilt
 * the mosaic twice since and that patch no longer has anything to match, so identity replaces
 * position: the mosaic passes each image's own `url` down to the media component as `original`, and
 * those props reach us already. No match means no star, rather than a star on the wrong image.
 */
function pickEmbedImage(images: FullEmbed["images"], media: MediaComponentProps | undefined) {
    if (!images?.length) return null;
    if (images.length === 1) return images[0];

    const original = media?.original;
    if (!original) return null;

    return images.find(img => img.url === original || img.proxyURL === original) ?? null;
}

function favouriteFromEmbed(embed: FullEmbed, media: MediaComponentProps | undefined): FavoriteButtonProps | null {
    if (embed.type === "gifv") return null;

    const { video, image, images, thumbnail } = embed;

    if (video) {
        // This field is missing on videos by third party providers (TikTok, YouTube ...)
        const isProxiedVideo = !!video.proxyURL;

        // External videos don't have a video.proxyURL property that could be used for the preview - use the static thumbnail instead
        const src = video.proxyURL ?? thumbnail?.proxyURL ?? video.url;

        // External videos' content.url usually doesn't point to a valid resource that could be embedded
        const url = !isProxiedVideo ? embed.url! : video.url;
        const shouldMarkExternal = !isDirectVideoFile(url);
        const previewSrc = shouldMarkExternal ? (thumbnail?.proxyURL ?? src) : src;

        return {
            ...video,
            format: FavouriteItemFormat.VIDEO,
            src: shouldMarkExternal ? markExternalVideoSrc(previewSrc) : previewSrc,
            url
        };
    }

    const img = pickEmbedImage(images, media) ?? image;
    if (!img) return null;

    const src = img.proxyURL ?? img.url;

    // Do not render the custom embed accessory if the original image already has a gif accessory
    if (isAnimatedMedia({ ...img, original: img.url, src, animated: false })) return null;

    return { ...img, format: FavouriteItemFormat.IMAGE, src: markStaticImageSrc(src) };
}

function favouriteFromMediaProps(media: MediaComponentProps | undefined): FavoriteButtonProps | null {
    if (media == null) return null;

    const { width = 600, height = 400, fileName, fileSize } = media;

    const url = media.original ?? media.downloadUrl ?? media.url ?? media.src;
    if (!url) return null;

    const contentType = media.mimeType ?? media.contentType ?? media.downloadContentType ?? "";

    // Identify visual media positively - the same components also render audio players and text
    // file previews, which have a src but nothing worth showing as a favourite thumbnail
    const isVideo = contentType.startsWith("video/") || isDirectVideoFile(url);
    const isImage = !isVideo && (
        contentType.startsWith("image/")
        || IMAGE_EXTENSIONS.test(URL.parse(url)?.pathname ?? "")
        || media.original != null
    );

    if (!isVideo && !isImage) {
        // A file card, audio player or text preview. It has no preview image, so its metadata is
        // encoded into src the way the Files tab expects. This isn't a valid url yet -
        // interceptAddToFavourites turns it into a real thumbnail url (keeping the metadata in the
        // hash) when the star is clicked.
        if (fileName == null) return null;

        const src = defs.encode(CustomItemFormat.ATTACHMENT, {
            id: "0",
            filename: fileName,
            size: fileSize ?? 0,
            url,
            proxy_url: url,
            content_type: contentType || "application/octet-stream",
            spoiler: fileName.startsWith("SPOILER_")
        })?.toString();
        if (!src) return null;

        return { format: FavouriteItemFormat.NONE, src, url, width, height };
    }

    const src = media.src ?? media.poster ?? url;

    // Animated media already has Discord's own favourite button
    if (isAnimatedMedia({ src, original: url, animated: false, srcIsAnimated: media.srcIsAnimated })) return null;

    return isVideo
        ? { format: FavouriteItemFormat.VIDEO, src, url, width, height }
        : { format: FavouriteItemFormat.IMAGE, src: markStaticImageSrc(src), url, width, height };
}

let warnedUnclassified = false;
function warnUnclassifiedMedia(media: MediaComponentProps) {
    if (warnedUnclassified) return;
    warnedUnclassified = true;

    logger.warn(
        "No favourite button for this media - couldn't work out its url from the props Discord passed.",
        "Props:", Object.keys(media).join(", ")
    );
}

function MediaAccessoryInner({ media, variant }: { media?: MediaComponentProps; variant?: "slot"; }) {
    const embed = React.useContext(EmbedContext);

    // Inside an embed the embed itself is the better source (it knows about gifv, external video
    // providers and thumbnails). Everything else - uploaded images, videos and files - only has props.
    const props: FavoriteButtonProps | null = useMemo(
        () => embed != null ? favouriteFromEmbed(embed, media) : favouriteFromMediaProps(media),
        [embed, media]
    );

    if (props == null) {
        if (media != null) warnUnclassifiedMedia(media);
        return null;
    }

    // "slot" means Discord's own accessory container is placing us, so we don't position ourselves.
    // Format NONE is only produced for the file card, which is laid out in a row, not over a preview.
    const className = variant === "slot"
        ? "media-slot"
        : props.format === FavouriteItemFormat.NONE ? "file-accessory" : "image-accessory";

    return (
        <div className={cl(className)}>
            <FavoriteButton {...props} className={css(Classes, "gifFavoriteButton")} />
        </div>
    );
}

export const FilePicker = ErrorBoundary.wrap(FilePickerInner, { noop: true });
export const ImagePicker = ErrorBoundary.wrap(ImagePickerInner, { noop: true });
export const VideoPicker = ErrorBoundary.wrap(VideoPickerInner, { noop: true });
export const MediaAccessory = ErrorBoundary.wrap(MediaAccessoryInner, { noop: true });

/** Which Discord components this build managed to find - logged once on start. */
export function lookupSelfCheck() {
    return {
        favouriteButton: getFavoriteButton() != null,
        searchBar: getManaSearchBar() != null,
        sendIcon: getSendIcon() != null
    };
}
