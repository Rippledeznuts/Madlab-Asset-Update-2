const fs = require("fs");
const path = require("path"); // Add path import
const { spawn } = require("child_process");
const puppeteer = require("puppeteer-core");
const sharp = require("sharp");
const fetch = (...args) => import("node-fetch").then(({ default: fetch }) => fetch(...args));

const SCRIPT_PATH = path.join(__dirname, "script.js");
const ICONS_DIR = path.join(__dirname, "icons");
const IMAGE_SIZE = 256;

// ---------------------------------------------------------
// Read existing prefabAssets from script.js
// ---------------------------------------------------------
let existingAssets = [];
try {
    const scriptContents = fs.readFileSync(SCRIPT_PATH, "utf8");
    const match = scriptContents.match(/const prefabAssets\s*=\s*\[([\s\S]*?)\];/);
    if (match) {
        existingAssets = eval(`[${match[1]}]`);
    }
} catch {
    console.warn("⚠️ Could not read prefabAssets from script.js");
}

function isDuplicate(name, issuer, hex) {
    return existingAssets.some(a =>
        a.name.toLowerCase() === name.toLowerCase() ||
        a.issuer.toLowerCase() === issuer.toLowerCase() ||
        a.hex.toLowerCase() === hex.toLowerCase()
    );
}

function formatHex(hex) {
    // Remove 0x prefix if present and convert to uppercase
    let cleanHex = hex.replace(/^0x/i, "").toUpperCase();
    
    // If it's exactly 3 characters (like "USD"), don't pad with zeros
    if (cleanHex.length === 3) {
        console.log(`📝 Found 3-character hex "${cleanHex}", keeping as-is (no padding)`);
        return cleanHex;
    }
    
    // If it's 3 characters followed by zeros, strip the zeros
    if (cleanHex.length > 3 && cleanHex.match(/^[0-9A-F]{3}0+$/)) {
        const shortHex = cleanHex.substring(0, 3);
        console.log(`📝 Found 3-character hex with trailing zeros "${cleanHex}", trimming to "${shortHex}"`);
        return shortHex;
    }
    
    // For everything else, pad to 40 characters as before
    return cleanHex.padEnd(40, "0");
}

function writeScriptJs() {
    const lines = existingAssets.map(a => {
        return `\t{ name: "${a.name}", issuer: "${a.issuer}", hex: "${a.hex}" },`;
    });
    const content = `const prefabAssets = [\n${lines.join("\n")}\n];`;
    fs.writeFileSync(SCRIPT_PATH, content, "utf8");
}

async function saveBlankIcon(filePath) {
    const blank = Buffer.alloc(IMAGE_SIZE * IMAGE_SIZE * 4, 0);
    await sharp(blank, { raw: { width: IMAGE_SIZE, height: IMAGE_SIZE, channels: 4 } })
        .png()
        .toFile(filePath);
}

async function downloadAndResizeImage(url, filePath) {
    if (!url || !url.startsWith("http")) {
        console.log(`ℹ No logo found, creating blank icon: ${path.basename(filePath)}`);
        return saveBlankIcon(filePath);
    }
    try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buffer = await res.buffer();
        await sharp(buffer)
            .resize(IMAGE_SIZE, IMAGE_SIZE, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
            .png()
            .toFile(filePath);
    } catch {
        console.log(`⚠️ Failed to download logo, creating blank icon: ${path.basename(filePath)}`);
        await saveBlankIcon(filePath);
    }
}

// ---------------------------------------------------------
// Name detection helper
// ---------------------------------------------------------
function getTokenNameFromUrl(url) {
    const match = url.match(/xrpl\/([^.]+)\./i);
    if (!match) return null;

    const raw = match[1];

    // Case 1: hex string
    if (/^[0-9a-fA-F]+$/.test(raw) && raw.length % 2 === 0) {
        try {
            const decoded = Buffer.from(raw, "hex").toString("utf8").replace(/[^a-zA-Z0-9]/g, '');
            if (decoded) return `$${decoded}`;
        } catch { /* ignore */ }
    }

    // Case 2: plain text ticker in URL
    if (/^[a-zA-Z0-9]+$/.test(raw)) {
        return `$${raw.toUpperCase()}`;
    }

    return null;
}

// ---------------------------------------------------------
// Scrape asset tab for image and save
// ---------------------------------------------------------
async function scrapeAsset(page, originPage = null) {
    const url = page.url();
    
    // Don't close the page immediately in case of error
    let shouldClosePage = true;
    
    try {
        const match = url.match(/xrpl\/([^.]+)\.(r[0-9a-zA-Z]+)/);
        if (!match) {
            console.log(`⚠️ Could not parse token info from URL: ${url}`);
            return;
        }

        const rawHex = match[1];
        const hex = formatHex(rawHex);
        const urlIssuer = match[2].replace(/_xrp$/i, ""); // This is lowercase from URL

        // 🔧 NEW: Extract proper case issuer from copy button OR page content
        let issuer = await extractProperIssuer(page);
        if (!issuer) {
            console.log(`💀 CRITICAL: Could not extract proper issuer, SKIPPING this token to avoid lowercase`);
            return; // Skip this token entirely rather than use lowercase
        }

        // 1️⃣ Try from URL first
        let name = getTokenNameFromUrl(url);

        // 2️⃣ If still null, try from page
        if (!name) {
            try {
                name = await page.$eval(".css-1xhj18k, .token-name", el => el.textContent.trim());
                if (name) name = `$${name.split(/\s+/)[0]}`;
            } catch (err) {
                console.log(`⚠️ Could not get name from page for ${url}: ${err.message}`);
            }
        }

        // 3️⃣ Skip if still no name
        if (!name || name === "$") {
            console.log(`⚠️ Could not determine name for ${url}, skipping`);
            return;
        }

        // Skip duplicates
        if (isDuplicate(name, issuer, hex)) {
            console.log(`⏭ Skipping duplicate: ${name}`);
            return;
        }

        // Check if page is still attached before proceeding
        try {
            await page.evaluate(() => document.title);
        } catch (err) {
            console.log(`⚠️ Page detached for ${name}, cannot extract icon`);
            shouldClosePage = false; // Don't try to close a detached page
            return;
        }

        // ---------------------------------------------------------
        // Enhanced Logo Extraction
        // ---------------------------------------------------------
        let imgSrc = await extractTokenIcon(page, name);

        if (!imgSrc) {
            console.warn(`⚠️ No logo found for ${name} — will use blank icon.`);
        } else {
            console.log(`📸 Found logo for ${name}: ${imgSrc.substring(0, 80)}...`);
        }

        // Save logo
        const fileName = `${name}-${issuer}.png`;
        const filePath = path.join(ICONS_DIR, fileName);
        await downloadAndResizeImage(imgSrc, filePath);

        // Save new asset
        existingAssets.push({ name, issuer, hex });
        writeScriptJs();
        console.log(`✅ Added new asset: ${name} (+1 new, total now ${existingAssets.length})`);

    } catch (err) {
        console.log(`⚠️ Error scraping ${url}:`, err.message);
        if (err.message.includes('detached')) {
            shouldClosePage = false;
        }
    } finally {
        // Only close the page if it's still attached
        if (shouldClosePage) {
            try {
                await page.close();
            } catch (err) {
                console.log(`⚠️ Could not close page: ${err.message}`);
            }
        }
    }
}

// ---------------------------------------------------------
// Enhanced token icon extraction based on DexScreener DOM structure
// ---------------------------------------------------------
async function extractTokenIcon(page, tokenName) {
    try {
        console.log(`🔍 Extracting icon for ${tokenName}...`);
        
        // Wait for page to load but not too long to avoid detachment
        console.log(`⏳ Waiting for page to load...`);
        await new Promise(resolve => setTimeout(resolve, 3000)); // Wait 3 seconds
        
        // Check if the page has actually loaded content
        const pageInfo = await page.evaluate(() => {
            return {
                title: document.title,
                bodyText: document.body ? document.body.textContent.substring(0, 200) : 'No body',
                imageCount: document.querySelectorAll('img').length,
                allImageCount: document.querySelectorAll('*').length
            };
        }).catch((err) => {
            console.log(`⚠️ Error checking page info: ${err.message}`);
            return { title: 'Error', bodyText: 'Error', imageCount: 0, allImageCount: 0 };
        });
        
        console.log(`📄 Page info: Title="${pageInfo.title}", Body="${pageInfo.bodyText}...", Images=${pageInfo.imageCount}, AllElements=${pageInfo.allImageCount}`);
        
        // If no images found, wait a bit more and try again
        if (pageInfo.imageCount === 0) {
            console.log(`⏳ No images found yet, waiting another 5 seconds...`);
            await new Promise(resolve => setTimeout(resolve, 5000));
        }
        
        // Try to wait for images to load
        try {
            await page.waitForSelector('img', { timeout: 10000 });
            console.log(`✅ Found img elements on page`);
        } catch (e) {
            console.log(`⚠️ No img elements found even after waiting: ${e.message}`);
        }
        
        // Strategy 1: Target the exact location from your screenshot - the main token icon in header
        let imgSrc = await page.evaluate(() => {
            // First, let's debug what images exist on the page
            const allImages = Array.from(document.querySelectorAll('img'));
            
            const imageInfo = allImages.map((img, idx) => {
                if (img.src && img.src.startsWith('http')) {
                    const rect = img.getBoundingClientRect();
                    return {
                        idx,
                        src: img.src.substring(0, 100),
                        width: rect.width,
                        height: rect.height,
                        className: img.className,
                        alt: img.alt || ''
                    };
                }
                return null;
            }).filter(Boolean);
            
            // Return the image info for debugging
            return { images: imageInfo, foundIcon: null };
        }).catch(err => {
            console.log(`❌ Error in page.evaluate:`, err.message);
            return { images: [], foundIcon: null };
        });
        
        console.log(`🔍 Found ${imgSrc.images.length} images on the page:`);
        imgSrc.images.forEach((img, idx) => {
            console.log(`  🖼️ Image ${idx}: ${img.src}... - Size: ${img.width}x${img.height} - Classes: "${img.className}" - Alt: "${img.alt}"`);
        });
        
        // Now try to find the token icon using specific selectors
        const tokenIconSrc = await page.evaluate(() => {
            // Based on the screenshot, look for images in the token header area
            // Try multiple specific selectors for the token icon location
            const selectors = [
                // Direct targeting based on your screenshot - the exact class structure
                'div.rounded.img_id img',
                'img.rounded.img_id', 
                '.rounded.img_id img',
                '.rounded.img_id',
                'div[class="rounded img_id"] img',
                'img[class="rounded img_id"]',
                
                // Look for img with specific class patterns from screenshot
                'img[class*="rounded"]',
                'img[class*="img_id"]',
                '.img_id img',
                '.img_id',
                
                // Try targeting by the container structure visible in your screenshot
                '[class*="css-"] img:first-child',
                
                // Token header/info area selectors - common DexScreener patterns
                '.token-info img:first-child',
                '.token-header img:first-child',
                '[class*="token-info"] img:first-child',
                '[class*="token-header"] img:first-child',
                '[class*="pair-header"] img:first-child',
                
                // Look for the first image in likely container classes
                '[class*="token"][class*="container"] img:first-child',
                '[class*="asset"][class*="info"] img:first-child',
                '[class*="pair"][class*="info"] img:first-child',
                
                // Try more generic approaches for the main content area
                'main img:first-of-type',
                'section img:first-of-type',
                '.main-content img:first-of-type',
                'article img:first-of-type',
                
                // Look for images in the top area of the page
                'header img:first-of-type',
                '[role="banner"] img:first-of-type'
            ];
            
            for (const selector of selectors) {
                try {
                    const img = document.querySelector(selector);
                    if (img) {
                        const src = img.src || img.getAttribute('src');
                        if (src && src.startsWith('http')) {
                            return { success: true, selector, src };
                        }
                    }
                } catch (e) {
                    // Continue to next selector
                }
            }
            
            return { success: false, selector: null, src: null };
        }).catch(err => {
            console.log(`❌ Error in selector evaluation:`, err.message);
            return { success: false, selector: null, src: null };
        });
        
        if (tokenIconSrc.success) {
            console.log(`✅ Found token icon with selector "${tokenIconSrc.selector}": ${tokenIconSrc.src.substring(0, 80)}...`);
            return tokenIconSrc.src;
        } else {
            console.log(`❌ No token icon found with specific selectors`);
        }
        
        // Strategy 2: Look for images by position and size (token icons are usually at the top and square)
        imgSrc = await page.evaluate(() => {
            const allImages = Array.from(document.querySelectorAll('img'));
            
            // Filter images by position (top 400px of viewport) and characteristics
            const topImages = allImages.filter(img => {
                if (!img.src || !img.src.startsWith('http')) return false;
                
                const rect = img.getBoundingClientRect();
                
                // Must be visible and in the top portion of the page
                if (rect.top > 400 || rect.width === 0 || rect.height === 0) return false;
                
                // Must be a reasonable size for a token icon (but more lenient)
                if (rect.width < 16 || rect.height < 16 || rect.width > 300 || rect.height > 300) return false;
                
                // Skip obvious UI elements by URL patterns
                const src = img.src.toLowerCase();
                if (src.includes('dexscreener.com/images/') || 
                    src.includes('favicon') || 
                    src.includes('/ui/') ||
                    src.includes('/static/icons/')) return false;
                
                return true;
            });
            
            // Sort by how "token-icon-like" they are
            topImages.sort((a, b) => {
                const aRect = a.getBoundingClientRect();
                const bRect = b.getBoundingClientRect();
                
                // Prefer images higher up on the page (more weight)
                const aTopScore = Math.max(0, 400 - aRect.top);
                const bTopScore = Math.max(0, 400 - bRect.top);
                
                // Prefer more square images
                const aAspect = Math.abs(1 - (aRect.width / aRect.height));
                const bAspect = Math.abs(1 - (bRect.width / bRect.height));
                
                // Prefer larger images (within reason)
                const aSizeScore = Math.min(aRect.width * aRect.height, 10000) / 100;
                const bSizeScore = Math.min(bRect.width * bRect.height, 10000) / 100;
                
                const aScore = aTopScore * 3 + (1 - aAspect) * 100 + aSizeScore;
                const bScore = bTopScore * 3 + (1 - bAspect) * 100 + bSizeScore;
                
                return bScore - aScore;
            });
            
            return {
                candidateCount: topImages.length,
                candidates: topImages.slice(0, 3).map(img => {
                    const rect = img.getBoundingClientRect();
                    return {
                        src: img.src.substring(0, 60),
                        width: rect.width,
                        height: rect.height,
                        top: rect.top
                    };
                }),
                bestSrc: topImages.length > 0 ? topImages[0].src : null
            };
        }).catch(() => ({ candidateCount: 0, candidates: [], bestSrc: null }));
        
        console.log(`🔍 Found ${imgSrc.candidateCount} candidate images in top area`);
        imgSrc.candidates.forEach((img, idx) => {
            console.log(`  🏆 Candidate ${idx}: ${img.src}... - Size: ${img.width}x${img.height} - Top: ${img.top}`);
        });
        
        if (imgSrc.bestSrc && imgSrc.bestSrc.startsWith('http')) {
            console.log(`✅ Strategy 2 (position-based) success: ${imgSrc.bestSrc.substring(0, 80)}...`);
            return imgSrc.bestSrc;
        }
        
        // Strategy 3: Look for images with token-related attributes or nearby text
        imgSrc = await page.evaluate(() => {
            const allImages = Array.from(document.querySelectorAll('img'));
            
            for (const img of allImages) {
                if (!img.src || !img.src.startsWith('http')) continue;
                
                const src = img.src.toLowerCase();
                const alt = (img.alt || '').toLowerCase();
                const className = (img.className || '').toLowerCase();
                
                // Check for token-related keywords in image attributes
                if (src.includes('token') || src.includes('coin') || src.includes('currency') ||
                    alt.includes('token') || alt.includes('coin') || alt.includes('currency') ||
                    className.includes('token') || className.includes('coin')) {
                    return img.src;
                }
                
                // Check if there's token-related text near the image
                const parent = img.closest('div, section, article, header');
                if (parent) {
                    const nearbyText = parent.textContent.toLowerCase();
                    if (nearbyText.includes('token') || nearbyText.includes('coin') || 
                        nearbyText.includes('pair') || nearbyText.includes('asset')) {
                        return img.src;
                    }
                }
            }
            
            return null;
        }).catch(() => null);
        
        if (imgSrc && imgSrc.startsWith('http')) {
            console.log(`✅ Strategy 3 (attribute-based) success: ${imgSrc.substring(0, 80)}...`);
            return imgSrc;
        }
        
        // Strategy 4: Last resort - get the first reasonable image on the page
        imgSrc = await page.evaluate(() => {
            const allImages = Array.from(document.querySelectorAll('img'));
            
            // First try: Any image that looks like it could be a token icon
            for (const img of allImages) {
                if (!img.src || !img.src.startsWith('http')) continue;
                
                // Skip obvious UI elements
                const src = img.src.toLowerCase();
                if (src.includes('dexscreener.com') || src.includes('favicon') || 
                    src.includes('logo.') || src.includes('brand')) continue;
                
                const rect = img.getBoundingClientRect();
                if (rect.width >= 16 && rect.height >= 16 && rect.width <= 256 && rect.height <= 256) {
                    return img.src;
                }
            }
            
            // Second try: Just get ANY external image
            for (const img of allImages) {
                if (img.src && img.src.startsWith('http') && !img.src.includes('dexscreener.com')) {
                    return img.src;
                }
            }
            
            return null;
        }).catch(() => null);
        
        if (imgSrc && imgSrc.startsWith('http')) {
            console.log(`✅ Strategy 4 (fallback) success: ${imgSrc.substring(0, 80)}...`);
            return imgSrc;
        }
        
        console.log(`❌ No token icon found for ${tokenName}`);
        return null;
        
    } catch (error) {
        console.error(`❌ Error extracting icon for ${tokenName}:`, error.message);
        return null;
    }
}

// ---------------------------------------------------------
// 🔧 NUCLEAR FUNCTION: Extract proper case issuer with MAXIMUM AGGRESSION
// ---------------------------------------------------------
async function extractProperIssuer(page) {
    try {
        console.log(`🔍 NUCLEAR ISSUER EXTRACTION - SEARCH EVERYTHING!`);
        
        // First, get the current URL to know which issuer we're looking for
        const pageUrl = await page.url();
        const pageUrlMatch = pageUrl.match(/xrpl\/([^.]+)\.(r[0-9a-zA-Z]+)/);
        if (!pageUrlMatch) {
            console.log(`❌ Cannot parse issuer from URL: ${pageUrl}`);
            return null;
        }
        
        const urlIssuer = pageUrlMatch[2].replace(/_xrp$/i, ""); // This is the lowercase version from URL
        const targetHex = pageUrlMatch[1];
        console.log(`🎯 TARGET: Looking for proper case version of "${urlIssuer}" with hex "${targetHex}"`);
        
        // Give page time to load completely
        await new Promise(resolve => setTimeout(resolve, 3000));
        
        // NUCLEAR APPROACH: Extract EVERYTHING from the page and search it all
        console.log(`💥 NUCLEAR SEARCH: Extracting ALL page content...`);
        const allPageContent = await page.evaluate((urlIssuer, targetHex) => {
            const results = {
                foundAddresses: [],
                searchSources: []
            };
            
            try {
                // 1. Get ENTIRE HTML source code
                const htmlSource = document.documentElement.outerHTML;
                results.searchSources.push(`HTML Source (${htmlSource.length} chars)`);
                
                // 2. Get all visible text
                const bodyText = document.body ? document.body.textContent : '';
                results.searchSources.push(`Body Text (${bodyText.length} chars)`);
                
                // 3. Get all script content
                const scripts = Array.from(document.querySelectorAll('script'));
                let scriptContent = '';
                scripts.forEach(script => {
                    if (script.textContent) scriptContent += script.textContent + '\n';
                });
                results.searchSources.push(`Script Content (${scriptContent.length} chars)`);
                
                // 4. Get all attributes from all elements
                let allAttributes = '';
                const allElements = document.querySelectorAll('*');
                for (const element of allElements) {
                    if (element.attributes) {
                        for (const attr of element.attributes) {
                            allAttributes += attr.value + ' ';
                        }
                    }
                }
                results.searchSources.push(`All Attributes (${allAttributes.length} chars)`);
                
                // 5. Get all data attributes specifically
                let dataAttributes = '';
                for (const element of allElements) {
                    if (element.dataset) {
                        for (const key in element.dataset) {
                            dataAttributes += element.dataset[key] + ' ';
                        }
                    }
                }
                results.searchSources.push(`Data Attributes (${dataAttributes.length} chars)`);
                
                // 6. Get window object properties (if accessible)
                let windowProps = '';
                try {
                    for (const prop in window) {
                        if (typeof window[prop] === 'string') {
                            windowProps += window[prop] + ' ';
                        }
                    }
                } catch (e) { /* ignore */ }
                results.searchSources.push(`Window Properties (${windowProps.length} chars)`);
                
                // Combine ALL content
                const allContent = [
                    htmlSource,
                    bodyText, 
                    scriptContent,
                    allAttributes,
                    dataAttributes,
                    windowProps
                ].join('\n');
                
        // SEARCH STRATEGY 1: Find ALL XRPL addresses that match our specific target
        const addressRegex = /(r[0-9A-Za-z]{25,34})/g;
        let match;
        const allAddresses = new Set();
        
        while ((match = addressRegex.exec(allContent)) !== null) {
            const foundAddr = match[1];
            // Only add addresses that match our target issuer (case insensitive)
            if (foundAddr.toLowerCase() === urlIssuer.toLowerCase()) {
                allAddresses.add(foundAddr);
            }
        }
        
        results.foundAddresses = Array.from(allAddresses);
                
                // SEARCH STRATEGY 2: Look for HEX.rAddress patterns
                const hexAddressRegex = /([0-9A-Fa-f]{3,40})\.(r[0-9A-Za-z]{25,34})/g;
                const hexMatches = [];
                
                while ((match = hexAddressRegex.exec(allContent)) !== null) {
                    const hex = match[1];
                    const issuer = match[2];
                    
                    // Check if this matches our target
                    if (hex.toLowerCase() === targetHex.toLowerCase() && 
                        issuer.toLowerCase() === urlIssuer.toLowerCase()) {
                        hexMatches.push({
                            hex: hex,
                            issuer: issuer,
                            full: match[0]
                        });
                    }
                }
                
                results.hexMatches = hexMatches;
                
                return results;
                
            } catch (err) {
                results.error = err.message;
                return results;
            }
        }, urlIssuer, targetHex).catch(err => {
            console.log(`❌ Nuclear search failed: ${err.message}`);
            return { foundAddresses: [], searchSources: [], error: err.message };
        });
        
        console.log(`💥 NUCLEAR SEARCH RESULTS:`);
        console.log(`   📊 Search Sources: ${allPageContent.searchSources.join(', ')}`);
        console.log(`   🎯 Found ${allPageContent.foundAddresses?.length || 0} target addresses`);
        console.log(`   🔗 Found ${allPageContent.hexMatches?.length || 0} hex-address pairs`);
        
        if (allPageContent.error) {
            console.log(`   ⚠️ Error: ${allPageContent.error}`);
        }
        
        // Check hex matches first (most reliable)
        if (allPageContent.hexMatches && allPageContent.hexMatches.length > 0) {
            console.log(`🔗 HEX MATCHES FOUND:`);
            allPageContent.hexMatches.forEach((match, idx) => {
                console.log(`   ${idx}: ${match.full} (issuer: ${match.issuer})`);
            });
            
            // Prioritize proper case (mixed case)
            const properCaseHexMatches = allPageContent.hexMatches.filter(match => {
                const issuer = match.issuer;
                const hasUpper = /[A-Z]/.test(issuer);
                const hasLower = /[a-z]/.test(issuer);
                return hasUpper && hasLower;
            });
            
            if (properCaseHexMatches.length > 0) {
                const result = properCaseHexMatches[0].issuer;
                console.log(`✅ NUCLEAR SUCCESS (HEX)! Found proper case: ${result}`);
                return result;
            } else {
                console.log(`⚠️ HEX matches found but none are proper case`);
            }
        }
        
        // Check direct address matches with CONTEXT VALIDATION
        if (allPageContent.foundAddresses && allPageContent.foundAddresses.length > 0) {
            console.log(`🎯 DIRECT ADDRESS MATCHES:`);
            allPageContent.foundAddresses.forEach((addr, idx) => {
                console.log(`   ${idx}: ${addr}`);
            });
            
            // Prioritize proper case (mixed case)
            const properCaseAddresses = allPageContent.foundAddresses.filter(addr => {
                const hasUpper = /[A-Z]/.test(addr);
                const hasLower = /[a-z]/.test(addr);
                return hasUpper && hasLower;
            });
            
            if (properCaseAddresses.length > 0) {
                // ADDITIONAL VALIDATION: Check if this address appears in the right context
                const validatedAddress = await page.evaluate((candidates, targetHex, urlIssuer) => {
                    try {
                        const htmlSource = document.documentElement.outerHTML;
                        
                        for (const candidate of candidates) {
                            // Look for this address in context with the target hex
                            const hexPattern1 = new RegExp(`${targetHex}[\\s\\S]{0,50}${candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
                            const hexPattern2 = new RegExp(`${candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]{0,50}${targetHex}`, 'i');
                            const fullPattern = new RegExp(`${targetHex}\\.${candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
                            
                            if (hexPattern1.test(htmlSource) || hexPattern2.test(htmlSource) || fullPattern.test(htmlSource)) {
                                console.log(`✅ CONTEXT VALIDATED: ${candidate} found near hex ${targetHex}`);
                                return candidate;
                            }
                        }
                        
                        // If no context validation, return the first proper case address
                        console.log(`⚠️ No context validation, using first proper case address`);
                        return candidates[0];
                    } catch (err) {
                        console.log('Error in context validation:', err.message);
                        return candidates[0];
                    }
                }, properCaseAddresses, targetHex, urlIssuer).catch(err => {
                    console.log(`❌ Context validation failed: ${err.message}`);
                    return properCaseAddresses[0];
                });
                
                if (validatedAddress) {
                    console.log(`✅ NUCLEAR SUCCESS (DIRECT)! Found proper case: ${validatedAddress}`);
                    return validatedAddress;
                }
            } else {
                console.log(`⚠️ Direct matches found but none are proper case:`);
                allPageContent.foundAddresses.forEach(addr => {
                    const hasUpper = /[A-Z]/.test(addr);
                    const hasLower = /[a-z]/.test(addr);
                    console.log(`     ${addr} - Upper: ${hasUpper}, Lower: ${hasLower}`);
                });
            }
        }
        
        // FINAL NUCLEAR OPTION: Try to click copy buttons and capture clipboard
        console.log(`💥 FINAL NUCLEAR OPTION: Copy button search...`);
        
        const clipboardResult = await page.evaluate((urlIssuer, targetHex) => {
            try {
                // Find ALL buttons on the page
                const allButtons = Array.from(document.querySelectorAll('button, [role="button"], .copy-button, [class*="copy"], [class*="clipboard"]'));
                
                console.log(`Found ${allButtons.length} potential copy buttons`);
                
                const results = [];
                
                // Look for buttons that might copy addresses
                for (let i = 0; i < Math.min(allButtons.length, 20); i++) { // Check first 20 buttons
                    const button = allButtons[i];
                    const rect = button.getBoundingClientRect();
                    
                    // Skip if not visible
                    if (rect.width === 0 || rect.height === 0) continue;
                    
                    // Look for address-like content in button context
                    const buttonText = button.textContent || '';
                    const buttonTitle = button.title || '';
                    const buttonAriaLabel = button.getAttribute('aria-label') || '';
                    const buttonClass = button.className || '';
                    
                    // Check if this button's context contains our target address
                    const parent = button.closest('div, section, span, td');
                    if (parent) {
                        const contextText = parent.textContent || '';
                        const addressMatches = contextText.match(/(r[0-9A-Za-z]{25,34})/g) || [];
                        
                        for (const addr of addressMatches) {
                            if (addr.toLowerCase() === urlIssuer.toLowerCase()) {
                                // Validate this is the right token by checking if the hex appears nearby
                                const contextWithHex = contextText.toLowerCase();
                                const targetHexLower = targetHex.toLowerCase();
                                
                                // Look for the hex in the context (either as-is or as part of a pattern)
                                if (contextWithHex.includes(targetHexLower) || 
                                    contextWithHex.includes(`${targetHexLower}.`) ||
                                    parent.innerHTML.toLowerCase().includes(targetHexLower)) {
                                    
                                    results.push({
                                        address: addr,
                                        buttonText: buttonText.substring(0, 50),
                                        buttonClass: buttonClass.substring(0, 50),
                                        contextText: contextText.substring(0, 100),
                                        validated: true
                                    });
                                } else {
                                    // Still add it but mark as unvalidated
                                    results.push({
                                        address: addr,
                                        buttonText: buttonText.substring(0, 50),
                                        buttonClass: buttonClass.substring(0, 50),
                                        contextText: contextText.substring(0, 100),
                                        validated: false
                                    });
                                }
                            }
                        }
                    }
                }
                
                return results;
            } catch (err) {
                console.log('Error in clipboard search:', err.message);
                return [];
            }
        }, urlIssuer, targetHex).catch(err => {
            console.log(`❌ Clipboard search failed: ${err.message}`);
            return [];
        });
        
        if (clipboardResult && clipboardResult.length > 0) {
            console.log(`📋 CLIPBOARD SEARCH RESULTS:`);
            clipboardResult.forEach((result, idx) => {
                console.log(`   ${idx}: ${result.address} (button: "${result.buttonText}", context: "${result.contextText}")`);
            });
            
            // Prioritize validated proper case results first
            const validatedProperCase = clipboardResult.filter(result => {
                const addr = result.address;
                const hasUpper = /[A-Z]/.test(addr);
                const hasLower = /[a-z]/.test(addr);
                return hasUpper && hasLower && result.validated;
            });
            
            if (validatedProperCase.length > 0) {
                const result = validatedProperCase[0].address;
                console.log(`✅ NUCLEAR SUCCESS (CLIPBOARD-VALIDATED)! Found proper case: ${result}`);
                return result;
            }
            
            // Fallback to any proper case
            const properCaseClipboard = clipboardResult.filter(result => {
                const addr = result.address;
                const hasUpper = /[A-Z]/.test(addr);
                const hasLower = /[a-z]/.test(addr);
                return hasUpper && hasLower;
            });
            
            if (properCaseClipboard.length > 0) {
                const result = properCaseClipboard[0].address;
                console.log(`✅ NUCLEAR SUCCESS (CLIPBOARD)! Found proper case: ${result}`);
                return result;
            }
        }
        
        console.log(`💀 NUCLEAR EXTRACTION FAILED - Address not found on page`);
        return null;
        
    } catch (error) {
        console.log(`❌ Error in nuclear issuer extraction: ${error.message}`);
        return null;
    }
}

// ---------------------------------------------------------
// Main
// ---------------------------------------------------------
(async () => {
    console.log("🚀 Launching Chrome in remote-debug mode and opening Dexscreener...");
    const chromePath = "/usr/bin/google-chrome"; // adjust if needed
    spawn(chromePath, [
        "--remote-debugging-port=9222",
        "--user-data-dir=/tmp/chrome-debug-profile",
        "https://dexscreener.com/xrpl"
    ], { detached: true });

    console.log("⏳ Waiting for Chrome to start...");
    await new Promise(res => setTimeout(res, 5000));

    console.log("🔌 Connecting to Chrome...");
    const res = await fetch("http://127.0.0.1:9222/json/version");
    const { webSocketDebuggerUrl } = await res.json();
    const browser = await puppeteer.connect({ browserWSEndpoint: webSocketDebuggerUrl });

    console.log("👀 Watching for new tabs...");
    browser.on("targetcreated", async target => {
        if (target.type() === "page") {
            const page = await target.page();
            const url = page.url();

            if (url.includes("dexscreener.com/xrpl/") && !url.endsWith("/xrpl")) {
                await scrapeAsset(page);
            }
        }
    });

    console.log("✅ Ready! Sort by MC, click assets — script will handle the rest.");
})();
