import { randomBytes } from "node:crypto";
import { resolveRedirectingURL } from "../links.js";
import { genericUserAgent } from "../settings.js";
import { createStream } from "../compat.js";
import { getCookie, updateCookie } from "../cookie-store.js";

const commonHeaders = {
    "user-agent": genericUserAgent,
    "sec-gpc": "1",
    "sec-fetch-site": "same-origin",
    "x-ig-app-id": "936619743392459"
}

const mobileHeaders = {
    "x-ig-app-locale": "en_US",
    "x-ig-device-locale": "en_US",
    "x-ig-mapped-locale": "en_US",
    "user-agent": "Instagram 275.0.0.27.98 Android (33/13; 280dpi; 720x1423; Xiaomi; Redmi 7; onclite; qcom; en_US; 458229237)",
    "accept-language": "en-US",
    "x-fb-http-engine": "Liger",
    "x-fb-client-ip": "True",
    "x-fb-server-cluster": "True",
    "content-length": "0",
}

const embedHeaders = {
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
    "Accept-Language": "en-GB,en;q=0.9",
    "Cache-Control": "max-age=0",
    "Dnt": "1",
    "Priority": "u=0, i",
    "Sec-Ch-Ua": 'Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99',
    "Sec-Ch-Ua-Mobile": "?0",
    "Sec-Ch-Ua-Platform": "macOS",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
    "Upgrade-Insecure-Requests": "1",
    "User-Agent": genericUserAgent,
}

const cachedDtsg = {
    value: '',
    expiry: 0
}

const getNumberFromQuery = (name, data) => {
    const s = data?.match(new RegExp(name + '=(\\d+)'))?.[1];
    if (+s) return +s;
}

const getObjectFromEntries = (name, data) => {
    const obj = data?.match(new RegExp('\\["' + name + '",.*?,({.*?}),\\d+\\]'))?.[1];
    return obj && JSON.parse(obj);
}

export default function instagram(obj) {
    const dispatcher = obj.dispatcher;
    const fetch = (input, init = {}) => globalThis.fetch(input, { ...init, signal: obj.signal ?? init.signal });
    const throwIfAborted = () => {
        if (obj.signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError');
    };

    async function findDtsgId(cookie) {
        try {
            if (cachedDtsg.expiry > Date.now()) return cachedDtsg.value;

            const data = await fetch('https://www.instagram.com/', {
                headers: {
                    ...commonHeaders,
                    cookie
                },
                dispatcher
            }).then(r => r.text());

            const token = data.match(/"dtsg":{"token":"(.*?)"/)[1];

            cachedDtsg.value = token;
            cachedDtsg.expiry = Date.now() + 86390000;

            if (token) return token;
            return false;
        }
        catch {}
    }

    async function request(url, cookie, method = 'GET', requestData) {
        let headers = {
            ...commonHeaders,
            'x-ig-www-claim': cookie?._wwwClaim || '0',
            'x-csrftoken': cookie?.values()?.csrftoken,
            cookie
        }
        if (method === 'POST') {
            headers['content-type'] = 'application/x-www-form-urlencoded';
        }

        const data = await fetch(url, {
            method,
            headers,
            body: requestData && new URLSearchParams(requestData),
            dispatcher
        });

        if (data.headers.get('X-Ig-Set-Www-Claim') && cookie)
            cookie._wwwClaim = data.headers.get('X-Ig-Set-Www-Claim');

        updateCookie(cookie, data.headers);
        return data.json();
    }

    async function getMediaId(id, { cookie, token } = {}) {
        const oembedURL = new URL('https://i.instagram.com/api/v1/oembed/');
        oembedURL.searchParams.set('url', `https://www.instagram.com/p/${id}/`);

        const oembed = await fetch(oembedURL, {
            headers: {
                ...mobileHeaders,
                ...( token && { authorization: `Bearer ${token}` } ),
                cookie
            },
            dispatcher
        }).then(r => r.json()).catch(() => {});

        return oembed?.media_id;
    }

    async function requestMobileApi(mediaId, { cookie, token } = {}) {
        const mediaInfo = await fetch(`https://i.instagram.com/api/v1/media/${mediaId}/info/`, {
            headers: {
                ...mobileHeaders,
                ...( token && { authorization: `Bearer ${token}` } ),
                cookie
            },
            dispatcher
        }).then(r => r.json()).catch(() => {});

        return mediaInfo?.items?.[0];
    }

    // The web surface answers a signed-in session with the post itself; the mobile host answers
    // login_required/challenge_required, the embed page stopped shipping its payload and GraphQL is
    // walled. Without a cookie this endpoint answers 429, so it is only asked when one exists.
    async function requestWebMedia(mediaId, cookie) {
        const info = await fetch(`https://www.instagram.com/api/v1/media/${mediaId}/info/`, {
            headers: {
                ...commonHeaders,
                cookie
            },
            dispatcher
        }).then(r => r.json()).catch(() => {});

        // A challenged session is a credential problem, not a missing post: say so instead of a wall.
        if (info?.status === 'fail') return { error: "content.post.private" };
        return info?.items?.[0];
    }

    async function requestHTML(id, cookie) {
        const data = await fetch(`https://www.instagram.com/p/${id}/embed/captioned/`, {
            headers: {
                ...embedHeaders,
                cookie
            },
            dispatcher
        }).then(r => r.text()).catch(() => {});

        // The embed stopped shipping its payload: a throw here used to end the chain before GraphQL.
        try {
            const embedData = JSON.parse(data?.match(/"init",\[\],\[(.*?)\]\],/)[1]);
            if (!embedData?.contextJSON) return false;
            return JSON.parse(embedData.contextJSON);
        } catch {
            return false;
        }
    }

    async function getGQLParams(id, cookie) {
        const req = await fetch(`https://www.instagram.com/p/${id}/`, {
            headers: {
                ...embedHeaders,
                cookie
            },
            dispatcher
        });

        const html = await req.text();
        const siteData = getObjectFromEntries('SiteData', html);
        const polarisSiteData = getObjectFromEntries('PolarisSiteData', html);
        const webConfig = getObjectFromEntries('DGWWebConfig', html);
        const pushInfo = getObjectFromEntries('InstagramWebPushInfo', html);
        const lsd = getObjectFromEntries('LSD', html)?.token || randomBytes(8).toString('base64url');
        const csrf = getObjectFromEntries('InstagramSecurityConfig', html)?.csrf_token;

        const anon_cookie = [
            csrf && "csrftoken=" + csrf,
            polarisSiteData?.device_id && "ig_did=" + polarisSiteData?.device_id,
            "wd=1280x720",
            "dpr=2",
            polarisSiteData?.machine_id && "mid=" + polarisSiteData.machine_id,
            "ig_nrcb=1"
        ].filter(a => a).join('; ');

        return {
            headers: {
                'x-ig-app-id': webConfig?.appId || '936619743392459',
                'X-FB-LSD': lsd,
                'X-CSRFToken': csrf,
                'X-Bloks-Version-Id': getObjectFromEntries('WebBloksVersioningID', html)?.versioningID,
                'x-asbd-id': 129477,
                cookie: anon_cookie
            },
            body: {
                __d: 'www',
                __a: '1',
                __s: '::' + Math.random().toString(36).substring(2).replace(/\d/g, '').slice(0, 6),
                __hs: siteData?.haste_session || '20126.HYP:instagram_web_pkg.2.1...0',
                __req: 'b',
                __ccg: 'EXCELLENT',
                __rev: pushInfo?.rollout_hash || '1019933358',
                __hsi: siteData?.hsi || '7436540909012459023',
                __dyn: randomBytes(154).toString('base64url'),
                __csr: randomBytes(154).toString('base64url'),
                __user: '0',
                __comet_req: getNumberFromQuery('__comet_req', html) || '7',
                av: '0',
                dpr: '2',
                lsd,
                jazoest: getNumberFromQuery('jazoest', html) || Math.floor(Math.random() * 10000),
                __spin_r: siteData?.__spin_r || '1019933358',
                __spin_b: siteData?.__spin_b || 'trunk',
                __spin_t: siteData?.__spin_t || Math.floor(new Date().getTime() / 1000),
            }
        };
    }

    async function requestGQL(id, cookie) {
        const { headers, body } = await getGQLParams(id, cookie);

        const req = await fetch('https://www.instagram.com/graphql/query', {
            method: 'POST',
            dispatcher,
            headers: {
                ...embedHeaders,
                ...headers,
                cookie,
                'content-type': 'application/x-www-form-urlencoded',
                'X-FB-Friendly-Name': 'PolarisPostActionLoadPostQueryQuery',
            },
            body: new URLSearchParams({
                ...body,
                fb_api_caller_class: 'RelayModern',
                fb_api_req_friendly_name: 'PolarisPostActionLoadPostQueryQuery',
                variables: JSON.stringify({
                    shortcode: id,
                    fetch_tagged_user_count: null,
                    hoisted_comment_id: null,
                    hoisted_reply_id: null
                }),
                server_timestamps: true,
                doc_id: '8845758582119845'
            }).toString()
        });

        return {
            gql_data: await req.json()
                        .then(r => r.data)
                        .catch(() => null)
        };
    }

    async function getErrorContext(id) {
        throwIfAborted();
        try {
            const { headers, body } = await getGQLParams(id);

            const req = await fetch('https://www.instagram.com/ajax/bulk-route-definitions/', {
                method: 'POST',
                dispatcher,
                headers: {
                    ...embedHeaders,
                    ...headers,
                    'content-type': 'application/x-www-form-urlencoded',
                    'X-Ig-D': 'www',
                },
                body: new URLSearchParams({
                    'route_urls[0]': `/p/${id}/`,
                    routing_namespace: 'igx_www',
                    ...body
                }).toString()
            });

            const response = await req.text();
            if (response.includes('"tracePolicy":"polaris.privatePostPage"'))
                return { error: 'content.post.private' };

            const [, mediaId, mediaOwnerId] = response.match(
                /"media_id":\s*?"(\d+)","media_owner_id":\s*?"(\d+)"/
            ) || [];

            if (mediaId && mediaOwnerId) {
                const rulingURL = new URL('https://www.instagram.com/api/v1/web/get_ruling_for_media_content_logged_out');
                rulingURL.searchParams.set('media_id', mediaId);
                rulingURL.searchParams.set('owner_id', mediaOwnerId);

                const rulingResponse = await fetch(rulingURL, {
                    headers: {
                        ...headers,
                        ...commonHeaders
                    },
                    dispatcher,
                }).then(a => a.json()).catch(() => ({}));

                if (rulingResponse?.title?.includes('Restricted'))
                    return { error: "content.post.age" };
            }
        } catch (err) {
            if (obj.signal?.aborted) throw err;
            return { error: "fetch.fail" };
        }

        return { error: "fetch.empty" };
    }

    /** A candidate framed like the post itself: the feed API puts a 4:5 crop first on some posts. */
    function ownShape(item, candidate) {
        const ratio = item?.original_width / item?.original_height;
        return Number.isFinite(ratio) && Number.isFinite(candidate?.width / candidate?.height)
            && Math.abs(candidate.width / candidate.height - ratio) < 0.01;
    }

    /** A crop is only visible when the API states both shapes; an unstated one is left alone. */
    const isCrop = (item, candidate) => candidate !== undefined
        && Number.isFinite(item?.original_width / item?.original_height)
        && !ownShape(item, candidate);

    /** The biggest candidate at all: a crop is still more of the post than a small full-shape rendition. */
    function pickCandidate(item) {
        return [...(item?.image_versions2?.candidates ?? [])]
            .reduce((best, c) => (best === undefined || c.width * c.height > best.width * best.height ? c : best), undefined);
    }

    /**
     * A feed URL carries a signed `stp` crop and answers 403 to any rewrite, so the post's own shape is
     * asked for once on the legacy media door, which signs it instead. Null keeps the API's answer:
     * a login wall answers this door too, and its redirect is no picture.
     * shortcut: this door caps a photo at 1080 px wide, Instagram's own display ceiling; upgrade if a
     * full-size uncropped URL ever appears.
     */
    async function uncroppedPhoto(id) {
        const res = await fetch(`https://www.instagram.com/p/${id}/media/?size=l`, {
            redirect: 'manual',
            headers: { 'user-agent': genericUserAgent },
            dispatcher
        }).catch(() => {});
        const location = res?.headers.get('location') ?? '';
        const signed = res?.status === 302 && /^https?:\/\/[^/]*\.(cdninstagram\.com|fbcdn\.net)\//i.test(location);
        // `size=t` proves the same door signs 1:1 crops, so only a rendition with no crop beats the API's.
        return signed && !/[?&]stp=c\d/.test(location) ? location : null;
    }

    function extractOldPost(data, id, alwaysProxy) {
        const shortcodeMedia = data?.gql_data?.shortcode_media || data?.gql_data?.xdt_shortcode_media;
        const sidecar = shortcodeMedia?.edge_sidecar_to_children;
        const fileMetadata = postMetadata(
            shortcodeMedia?.edge_media_to_caption?.edges?.[0]?.node?.text,
            shortcodeMedia?.owner?.username
        );

        if (sidecar) {
            const picker = sidecar.edges.filter(e => e.node?.display_url)
                .map((e, i) => {
                    const type = e.node?.is_video && e.node?.video_url ? "video" : "photo";

                    let url;
                    if (type === "video") {
                        url = e.node?.video_url;
                    } else if (type === "photo") {
                        url = e.node?.display_url;
                    }

                    let itemExt = type === "video" ? "mp4" : "jpg";

                    let proxyFile;
                    if (alwaysProxy) proxyFile = createStream({
                        service: "instagram",
                        type: "proxy",
                        url,
                        filename: `instagram_${id}_${i + 1}.${itemExt}`
                    });

                    return {
                        type,
                        url: proxyFile || url,
                        /* thumbnails have `Cross-Origin-Resource-Policy`
                        ** set to `same-origin`, so we need to proxy them */
                        thumb: createStream({
                            service: "instagram",
                            type: "proxy",
                            url: e.node?.display_url,
                            filename: `instagram_${id}_${i + 1}.jpg`
                        })
                    }
                });

            if (picker.length) return { picker, ...fileMetadata }
        }

        if (shortcodeMedia?.video_url) {
            return {
                urls: shortcodeMedia.video_url,
                filename: `instagram_${id}.mp4`,
                audioFilename: `instagram_${id}_audio`,
                // A clip past the ceiling shows the post's own frame instead of bytes (ADR-027).
                cover: shortcodeMedia.display_url,
                ...fileMetadata
            }
        }

        if (shortcodeMedia?.display_url) {
            return {
                urls: shortcodeMedia.display_url,
                isPhoto: true,
                filename: `instagram_${id}.jpg`,
                ...fileMetadata
            }
        }
    }

    async function extractNewPost(data, id, alwaysProxy) {
        const carousel = data.carousel_media;
        const fileMetadata = postMetadata(data?.caption?.text, data?.user?.username);
        if (carousel) {
            const picker = carousel.filter(e => e?.image_versions2)
                .map((e, i) => {
                    const type = e.video_versions ? "video" : "photo";
                    const imageUrl = pickCandidate(e)?.url;

                    let url = imageUrl;
                    let itemExt = type === "video" ? "mp4" : "jpg";

                    if (type === "video") {
                        const video = e.video_versions.reduce((a, b) => a.width * a.height < b.width * b.height ? b : a);
                        url = video.url;
                    }

                    let proxyFile;
                    if (alwaysProxy) proxyFile = createStream({
                        service: "instagram",
                        type: "proxy",
                        url,
                        filename: `instagram_${id}_${i + 1}.${itemExt}`
                    });

                    return {
                        type,
                        url: proxyFile || url,
                        /* thumbnails have `Cross-Origin-Resource-Policy`
                        ** set to `same-origin`, so we need to always proxy them */
                        thumb: createStream({
                            service: "instagram",
                            type: "proxy",
                            url: imageUrl,
                            filename: `instagram_${id}_${i + 1}.jpg`
                        })
                    }
                })
                // A photo without a single candidate has no file to play.
                .filter((item) => item.url);

            if (picker.length) return { picker, ...fileMetadata }
        } else if (data.video_versions) {
            const video = data.video_versions.reduce((a, b) => a.width * a.height < b.width * b.height ? b : a)
            return {
                urls: video.url,
                filename: `instagram_${id}.mp4`,
                audioFilename: `instagram_${id}_audio`,
                // A clip past the ceiling shows the post's own frame instead of bytes (ADR-027).
                cover: pickCandidate(data)?.url,
                ...fileMetadata
            }
        } else if (data.image_versions2?.candidates) {
            const best = pickCandidate(data);
            // No candidate at all is no photo, which getPost answers as fetch.empty.
            if (best === undefined) return;
            // A crop is the API's preview of the post, not the post: the legacy door signs the full shape.
            const url = isCrop(data, best) ? (await uncroppedPhoto(id)) ?? best.url : best.url;
            return {
                urls: url,
                isPhoto: true,
                filename: `instagram_${id}.jpg`,
                ...fileMetadata
            }
        }
    }

    /** Caption and owner travel with the media, so a download keeps the post's own words. */
    function postMetadata(caption, owner) {
        if (typeof caption !== "string") caption = undefined;
        if (typeof owner !== "string") owner = undefined;
        if (!caption && !owner) return {};
        return { fileMetadata: { ...(caption && { title: caption }), ...(owner && { artist: owner }) } };
    }

    async function getPost(id, alwaysProxy) {
        /** A payload only counts when a post can be read out of it: `{ gql_data: undefined }` is a
        ** wall, and `undefined !== null` used to call it data and end the chain. */
        const hasData = (data) => Boolean(
            data?.gql_data?.shortcode_media
            ?? data?.gql_data?.xdt_shortcode_media
            ?? data?.carousel_media
            ?? data?.video_versions
            ?? data?.image_versions2,
        );
        let data, result;
        throwIfAborted();
        try {
            const cookie = getCookie('instagram');

            const bearer = getCookie('instagram_bearer');
            const token = bearer?.values()?.token;

            // get media_id for mobile api, three methods
            let media_id = await getMediaId(id);
            throwIfAborted();
            if (!media_id && token) media_id = await getMediaId(id, { token });
            throwIfAborted();
            if (!media_id && cookie) media_id = await getMediaId(id, { cookie });
            throwIfAborted();

            // the one surface a signed-in session still reaches: oembed names the id, this names the media
            if (media_id && cookie) {
                const web = await requestWebMedia(media_id, cookie);
                throwIfAborted();
                if (web?.error) return web;
                data = web;
            }

            // mobile api (bearer)
            if (media_id && token && !hasData(data)) data = await requestMobileApi(media_id, { token });
            throwIfAborted();

            // mobile api (no cookie, cookie)
            if (media_id && !hasData(data)) data = await requestMobileApi(media_id);
            throwIfAborted();
            if (media_id && cookie && !hasData(data)) data = await requestMobileApi(media_id, { cookie });
            throwIfAborted();

            // html embed (no cookie, cookie)
            if (!hasData(data)) data = await requestHTML(id);
            throwIfAborted();
            if (!hasData(data) && cookie) data = await requestHTML(id, cookie);
            throwIfAborted();

            // web app graphql api (no cookie, cookie)
            if (!hasData(data)) data = await requestGQL(id);
            throwIfAborted();
            if (!hasData(data) && cookie) data = await requestGQL(id, cookie);
            throwIfAborted();
        } catch (err) {
            if (obj.signal?.aborted) throw err;
        }

        if (!hasData(data)) {
            throwIfAborted();
            const context = await getErrorContext(id);
            throwIfAborted();
            return context;
        }

        if (data?.gql_data) {
            result = extractOldPost(data, id, alwaysProxy)
        } else {
            result = await extractNewPost(data, id, alwaysProxy)
        }

        if (result) return result;
        return { error: "fetch.empty" }
    }

    async function usernameToId(username, cookie) {
        const url = new URL('https://www.instagram.com/api/v1/users/web_profile_info/');
            url.searchParams.set('username', username);

        try {
            const data = await request(url, cookie);
            return data?.data?.user?.id;
        } catch {}
    }

    async function getStory(username, id) {
        const cookie = getCookie('instagram');
        if (!cookie) return { error: "link.unsupported" };

        const userId = await usernameToId(username, cookie);
        if (!userId) return { error: "fetch.empty" };

        const dtsgId = await findDtsgId(cookie);

        const url = new URL('https://www.instagram.com/api/graphql/');
        const requestData = {
            fb_dtsg: dtsgId,
            jazoest: '26438',
            variables: JSON.stringify({
                reel_ids_arr : [ userId ],
            }),
            server_timestamps: true,
            doc_id: '25317500907894419'
        };

        let media;
        try {
            const data = (await request(url, cookie, 'POST', requestData));
            media = data?.data?.xdt_api__v1__feed__reels_media?.reels_media?.find(m => m.id === userId);
        } catch {}

        const item = media.items.find(m => m.pk === id);
        if (!item) return { error: "fetch.empty" };

        if (item.video_versions) {
            const video = item.video_versions.reduce((a, b) => a.width * a.height < b.width * b.height ? b : a)
            return {
                urls: video.url,
                filename: `instagram_${id}.mp4`,
                audioFilename: `instagram_${id}_audio`
            }
        }

        if (item.image_versions2?.candidates) {
            return {
                urls: item.image_versions2.candidates[0].url,
                isPhoto: true,
                filename: `instagram_${id}.jpg`,
            }
        }

        return { error: "link.unsupported" };
    }

    const { postId, shareId, storyId, username, alwaysProxy } = obj;

    if (shareId) {
        return resolveRedirectingURL(
            `https://www.instagram.com/share/${shareId}/`,
            // for some reason instagram decides to return HTML
            // instead of a redirect when requesting with a normal
            // browser user-agent
            {'User-Agent': 'curl/7.88.1'},
            obj.signal
        ).then(match => instagram({
            ...obj, ...match,
            shareId: undefined
        }));
    }

    if (postId) return getPost(postId, alwaysProxy);
    if (username && storyId) return getStory(username, storyId);

    return { error: "fetch.empty" }
}
