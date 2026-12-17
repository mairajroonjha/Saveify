const BACKEND_URL = "https://saveify-backend.mirajroonjha.workers.dev";

let activeOption = 'monthly';
let pricingData = [];

async function loadPricing() {
    const container = document.getElementById("pricing-grid-container");
    
    // 1. Show skeleton cards while loading if empty
    if (container && (!container.children.length || container.querySelector('.skeleton'))) {
        container.innerHTML = `
            <div class="skeleton-card"><div class="skeleton skeleton-title"></div><div class="skeleton skeleton-text"></div><div class="skeleton skeleton-btn"></div></div>
            <div class="skeleton-card"><div class="skeleton skeleton-title"></div><div class="skeleton skeleton-text"></div><div class="skeleton skeleton-btn"></div></div>
            <div class="skeleton-card"><div class="skeleton skeleton-title"></div><div class="skeleton skeleton-text"></div><div class="skeleton skeleton-btn"></div></div>
        `;
    }

    const fetcher = async () => {
        const headers = {};
        const token = localStorage.getItem("user_token");
        if (token) headers["Authorization"] = `Bearer ${token}`;
        
        const res = await fetch(`${BACKEND_URL}/api/pricing`, { headers });
        return await res.json();
    };

    try {
        let data;
        if (window.ApiCache) {
            data = await window.ApiCache.fetchWithCache("public_pricing", fetcher, { ttlMs: 300000, persist: true });
        } else {
            data = await fetcher();
        }

        if (data && data.success) {
            pricingData = data.pricing;
            if (data.trial_days) {
                document.querySelectorAll(".trial-days-count").forEach(el => {
                    el.innerText = data.trial_days;
                });
            }
            renderPricing();
        }
    } catch (e) {
        console.error("Failed to load prices from backend:", e);
        // Fallback default prices if backend is offline/seeding
        pricingData = [
            { id: 1, pc_slots: 1, billing_option: 'monthly', price: 299, promo_discount: 0 },
            { id: 2, pc_slots: 2, billing_option: 'monthly', price: 449, promo_discount: 0 },
            { id: 3, pc_slots: 3, billing_option: 'monthly', price: 599, promo_discount: 0 },
            { id: 4, pc_slots: 1, billing_option: 'yearly', price: 2499, promo_discount: 0 },
            { id: 5, pc_slots: 2, billing_option: 'yearly', price: 3749, promo_discount: 0 },
            { id: 6, pc_slots: 3, billing_option: 'yearly', price: 4999, promo_discount: 0 },
            { id: 7, pc_slots: 1, billing_option: 'lifetime', price: 3999, promo_discount: 0 },
            { id: 8, pc_slots: 2, billing_option: 'lifetime', price: 5999, promo_discount: 0 },
            { id: 9, pc_slots: 3, billing_option: 'lifetime', price: 7999, promo_discount: 0 },
        ];
        renderPricing();
    }
}


function switchBilling(option) {
    activeOption = option;
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.remove('active');
        if (btn.innerText.toLowerCase().includes(option)) {
            btn.classList.add('active');
        }
    });
    renderPricing();
}

function renderPricing() {
    const container = document.getElementById("pricing-grid-container");
    if (!container) return;
    
    container.innerHTML = "";

    // Render 1 PC Free Forever Edition card (2/3 PC paid packs intentionally hidden for now)
    const freeCard = document.createElement("div");
    freeCard.className = "pricing-card-3d popular";
    freeCard.innerHTML = `
        <div class="pricing-badge" style="background: linear-gradient(135deg, #10b981 0%, #059669 100%);">Free Forever</div>
        <div>
            <div class="pricing-header">
                <h3>1 PC Free Edition</h3>
                <p>Full uncapped downloading on 1 Windows PC</p>
            </div>
            <div class="pricing-price">
                Rs. 0 <span>/ forever</span>
            </div>
            <ul class="pricing-features">
                <li><i class="fa-solid fa-check"></i> 1 Active Windows PC Slot</li>
                <li><i class="fa-solid fa-check"></i> Full 32-connection acceleration</li>
                <li><i class="fa-solid fa-check"></i> Uncapped download speed &amp; YouTube playlists</li>
                <li><i class="fa-solid fa-check"></i> Free lifetime updates — no credit card required</li>
            </ul>
        </div>
        <button class="pricing-btn-3d" onclick="window.location.href='portal.html'">Get Started Free</button>
    `;
    container.appendChild(freeCard);
}

function buyPlan(planId) {
    const plan = pricingData.find(p => p.id === planId);
    if (!plan) {
        window.location.href = "portal.html";
        return;
    }
    window.location.href = `portal.html?billing=${plan.billing_option}&slots=${plan.pc_slots}`;
}

// Initial load
window.buyPlan = buyPlan;
window.switchBilling = switchBilling;
window.addEventListener("DOMContentLoaded", loadPricing);
