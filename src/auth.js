// Authentication renderer handler for Electron client login/signup & OTP password reset

const BACKEND_URL = "https://saveify-backend.mirajroonjha.workers.dev";

let mode = "login"; // 'login' | 'register' | 'reset-request' | 'reset-verify'
let resetTargetEmail = "";

const emailInput = document.getElementById("email");
const passwordInput = document.getElementById("password");
const errorMsg = document.getElementById("error-msg");
const btnSubmit = document.getElementById("btn-submit");
const btnText = document.getElementById("btn-text");
const btnSpinner = document.getElementById("btn-spinner");
const toggleLink = document.getElementById("toggle-auth-mode");
const subtitle = document.getElementById("auth-subtitle");

const authForm = document.getElementById("auth-form");
const registerFields = document.getElementById("register-fields");
const forgotRow = document.getElementById("forgot-row");
const firstNameInput = document.getElementById("first_name");
const lastNameInput = document.getElementById("last_name");

const resetStep1Box = document.getElementById("reset-step-1-box");
const resetStep2Box = document.getElementById("reset-step-2-box");
const resetEmailInput = document.getElementById("reset-email");
const resetCodeInput = document.getElementById("reset-code");
const resetNewPasswordInput = document.getElementById("reset-new-password");
const resetConfirmPasswordInput = document.getElementById("reset-confirm-password");
const resetEmailBadge = document.getElementById("reset-email-badge");

function showError(msg, isSuccess = false) {
    errorMsg.innerText = msg;
    errorMsg.style.display = "block";
    errorMsg.style.backgroundColor = isSuccess ? "rgba(16, 185, 129, 0.1)" : "rgba(239, 68, 68, 0.1)";
    errorMsg.style.borderColor = isSuccess ? "rgba(16, 185, 129, 0.25)" : "rgba(239, 68, 68, 0.25)";
    errorMsg.style.color = isSuccess ? "var(--success-color, #10b981)" : "var(--danger-color)";
}

function hideMessage() {
    errorMsg.style.display = "none";
}

function showView(targetMode) {
    mode = targetMode;
    hideMessage();

    authForm.style.display = "none";
    toggleLink.style.display = "none";
    if (resetStep1Box) resetStep1Box.style.display = "none";
    if (resetStep2Box) resetStep2Box.style.display = "none";

    if (mode === "login") {
        authForm.style.display = "block";
        toggleLink.style.display = "block";
        registerFields.style.display = "none";
        if (forgotRow) forgotRow.style.display = "flex";
        firstNameInput.required = false;
        lastNameInput.required = false;
        subtitle.innerText = "Log in to verify your 15-day free trial";
        btnText.innerText = "Log In";
        toggleLink.innerHTML = "Don't have an account? <span>Register</span>";
    } else if (mode === "register") {
        authForm.style.display = "block";
        toggleLink.style.display = "block";
        registerFields.style.display = "block";
        if (forgotRow) forgotRow.style.display = "none";
        firstNameInput.required = true;
        lastNameInput.required = true;
        subtitle.innerText = "Create an account to start your 15-day free trial";
        btnText.innerText = "Register";
        toggleLink.innerHTML = "Already have an account? <span>Log In</span>";
    } else if (mode === "reset-request") {
        if (resetStep1Box) resetStep1Box.style.display = "block";
        subtitle.innerText = "Reset your password via 6-digit email OTP";
        if (emailInput.value.trim() && resetEmailInput && !resetEmailInput.value.trim()) {
            resetEmailInput.value = emailInput.value.trim();
        }
    } else if (mode === "reset-verify") {
        if (resetStep2Box) resetStep2Box.style.display = "block";
        subtitle.innerText = "Enter the 6-digit OTP code from your email";
        if (resetEmailBadge) {
            resetEmailBadge.innerText = resetTargetEmail;
        }
    }
}

function toggleMode() {
    showView(mode === "login" ? "register" : "login");
}

function openForgotPassword() {
    showView("reset-request");
}

function backToLogin() {
    showView("login");
}

async function submitAuthRequest(reqMode, payload) {
    const endpointMap = {
        login: "/api/auth/login",
        register: "/api/auth/register",
        "reset-request": "/api/auth/reset-password/request",
        "reset-verify": "/api/auth/reset-password/verify"
    };
    if (window.api && window.api.submitAuth) {
        return await window.api.submitAuth(reqMode, payload);
    }
    const response = await fetch(`${BACKEND_URL}${endpointMap[reqMode]}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
    });
    const data = await response.json();
    return { ok: response.ok, status: response.status, data };
}

async function handleAuthSubmit(event) {
    event.preventDefault();
    hideMessage();

    const email = emailInput.value.trim();
    const password = passwordInput.value;
    const first_name = firstNameInput.value.trim();
    const last_name = lastNameInput.value.trim();

    if (!email || !password || (mode === "register" && (!first_name || !last_name))) {
        showError("Please fill out all required fields.");
        return;
    }

    btnSubmit.disabled = true;
    btnSpinner.style.display = "inline-block";

    const bodyPayload = mode === "register"
        ? { first_name, last_name, email, password }
        : { email, password };

    try {
        const authResult = await submitAuthRequest(mode, bodyPayload);
        const data = authResult.data || {};
        if (authResult.ok && data.success) {
            if (mode === "register") {
                showError(data.message || "Registration completed successfully! You can now log in.", true);
                firstNameInput.value = "";
                lastNameInput.value = "";
                passwordInput.value = "";
                setTimeout(() => {
                    showView("login");
                }, 2500);
            } else {
                await window.api.saveAuthToken({ token: data.token, email: data.email });
            }
        } else {
            showError(data.error || authResult.error || "Authentication failed. Please check credentials.");
        }
    } catch (e) {
        console.error("Auth request failed:", e);
        showError("Could not connect to authentication server. Please check internet connection.");
    } finally {
        btnSubmit.disabled = false;
        btnSpinner.style.display = "none";
    }
}

async function handleResetRequestSubmit(event) {
    event.preventDefault();
    hideMessage();

    const email = resetEmailInput.value.trim();
    if (!email) {
        showError("Please enter your registered email address.");
        return;
    }

    const btn = document.getElementById("btn-send-reset-otp");
    const spinner = document.getElementById("btn-reset-req-spinner");
    btn.disabled = true;
    if (spinner) spinner.style.display = "inline-block";

    try {
        const res = await submitAuthRequest("reset-request", { email });
        const data = res.data || {};
        if (res.ok && data.success) {
            resetTargetEmail = email;
            showView("reset-verify");
            showError(data.message || "6-digit OTP code sent! Check your email inbox or spam folder.", true);
        } else {
            showError(data.error || res.error || "Failed to send verification code.");
        }
    } catch (e) {
        showError("Could not connect to server. Please check internet connection.");
    } finally {
        btn.disabled = false;
        if (spinner) spinner.style.display = "none";
    }
}

async function resendResetOtp() {
    if (!resetTargetEmail) return;
    hideMessage();
    try {
        const res = await submitAuthRequest("reset-request", { email: resetTargetEmail });
        const data = res.data || {};
        if (res.ok && data.success) {
            showError("A fresh 6-digit OTP code has been sent to your email!", true);
        } else {
            showError(data.error || res.error || "Failed to resend OTP.");
        }
    } catch (e) {
        showError("Could not resend verification code.");
    }
}

async function handleResetVerifySubmit(event) {
    event.preventDefault();
    hideMessage();

    const code = resetCodeInput.value.trim();
    const newPassword = resetNewPasswordInput.value;
    const confirmPassword = resetConfirmPasswordInput.value;

    if (!code || code.length !== 6) {
        showError("Please enter the 6-digit OTP code sent to your email.");
        return;
    }
    if (newPassword.length < 6) {
        showError("Password must be at least 6 characters long.");
        return;
    }
    if (newPassword !== confirmPassword) {
        showError("Passwords do not match. Please re-enter carefully.");
        return;
    }

    const btn = document.getElementById("btn-confirm-reset");
    const spinner = document.getElementById("btn-reset-ver-spinner");
    btn.disabled = true;
    if (spinner) spinner.style.display = "inline-block";

    try {
        const res = await submitAuthRequest("reset-verify", {
            email: resetTargetEmail,
            code,
            newPassword
        });
        const data = res.data || {};
        if (res.ok && data.success) {
            resetCodeInput.value = "";
            resetNewPasswordInput.value = "";
            resetConfirmPasswordInput.value = "";
            emailInput.value = resetTargetEmail;
            passwordInput.value = "";
            showView("login");
            showError(data.message || "Password updated successfully! You can now log in.", true);
        } else {
            showError(data.error || res.error || "OTP verification failed.");
        }
    } catch (e) {
        showError("Could not verify OTP. Please try again.");
    } finally {
        btn.disabled = false;
        if (spinner) spinner.style.display = "none";
    }
}

const btnGoogle = document.getElementById("btn-google");
if (btnGoogle) {
    btnGoogle.addEventListener('click', async () => {
        hideMessage();
        btnGoogle.disabled = true;

        try {
            const res = await window.api.startGoogleAuth();
            if (res && res.success) {
                if (res.isPending) {
                    showError(res.message || "Google account registered! Awaiting admin approval.", true);
                } else {
                    await window.api.saveAuthToken({ token: res.token, email: res.email });
                }
            } else {
                showError(res.error || "Google authentication failed.");
            }
        } catch (e) {
            console.error("Google Auth failed:", e);
            showError("Google Authentication encountered an error.");
        } finally {
            btnGoogle.disabled = false;
        }
    });
}
