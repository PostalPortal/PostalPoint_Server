/*
 * Click nbfs://nbhost/SystemFileSystem/Templates/Licenses/license-default.txt to change this license
 * Click nbfs://nbhost/SystemFileSystem/Templates/ClientSide/javascript.js to edit this template
 */

/**
 * Set lines of text on the display. Max 16 chars per line.
 * @param {string} textLines "line1\nline2", etc
 */
export function setDisplayText(textLines) {
    console.info("Displaying lines on screen: ", textLines);
}

/**
 * Render a progress bar on the bottom edge of the display.
 * Set percentage to zero to hide it.
 * @param {number} percentage 1-100
 */
export function drawProgressBar(percentage = 0) {
    console.info("Setting bar percentage to ", textLines);
}

/**
 * Returns a promise that resolves when the hardware button is pressed.
 * @returns {Promise} Resolves to true if pressed, false if timeout reached.
 */
export async function waitForButtonPress(timeout = 60) {
    var wait = async function (s) {
        return new Promise((_, reject) => {
            setTimeout(() => reject(new Error('timeout')), s * 1000);
        });
    };
    var simpress = async function (s) {
        return new Promise((resolve, reject) => {
            setTimeout(() => resolve(true), s * 1000);
        });
    }
    var result = await Promise.race([
        wait(timeout),
        simpress(5)        // TODO: Wait for button press
    ]);
    return result;
}