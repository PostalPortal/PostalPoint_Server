/*
 Copyright 2024-2026 PostalPortal LLC. All rights reserved.
 */

export function getPage(id = "") {
    switch (id) {
        case "":
        case "/":
        case "index":
            return getIndexPage();
        case "500":
            return getErrorPage(500);
        case "404":
        default:
            return getErrorPage(404);
    }
}

function getErrorPage(errorCode = 404) {
    var errorText = "";
    switch (errorCode) {
        case 404:
            errorText = "Page Not Found";
            break;
        case 500:
            errorText = "Internal Server Error";
            break;
    }
    var page = `<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width, height=device-height, initial-scale=1.0, minimum-scale=1.0">
<title>Error ${errorCode} - PostalPoint Database API Service</title>
<style>
html, body {
    margin: 0;
    padding: 0;
    font-family: Ubuntu, Roboto, Arial, sans-serif;
    width: 100%;
}
main {
    width: 100%;
    margin-top: 5vh;
    text-align: center;
    overflow-y: auto;
}
</style>
</head>
<body>
<main>
<h1>PostalPoint&reg; Server - Local Network Database Host</h1>
<p>This is a database server for PostalPoint Retail Shipping Software.</p>
<h3>Error ${errorCode}: ${errorText}</h3>
</main>
</body>
</html>
`;
    return page;
}

function getIndexPage() {
    var indexPage = `<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width, height=device-height, initial-scale=1.0, minimum-scale=1.0">
<title>PostalPoint Server</title>
<link rel="icon" type="image/png" sizes="64x64" href="/favicon.png">
<style>
* {
    --form-width: 500px;
}
html, body {
    margin: 0;
    padding: 0;
    font-family: Ubuntu, Roboto, Arial, sans-serif;
    width: 100%;
}
main {
    width: 100%;
    margin-top: 5vh;
    text-align: center;
    overflow-y: auto;
}
#outframe {
    border: 1px solid black;
    border-radius: 10px;
    overflow-y: scroll;
    overflow-x: auto;
    width: calc(var(--form-width) * 1.5);
    max-width: 90vw;
}
#reqform {
    display: flex;
    flex-direction: column;
    width: var(--form-width);
    max-width: 90vw;
    margin: 0 auto;
}
#reqform input,select,textarea {
    margin: 0.5em 0;
}
textarea#reqbody {
    min-height: 100px;
}
</style>
</head>
<body>
<main>
<img src="/favicon.png" />
<h1>PostalPoint&reg; Server</h1>
<h2>Local Network Database Host</h2>
<p>This is a database server for PostalPoint Retail Shipping Software.</p>
<h3>Manual Access Tool</h3>
<p>This form can be used to manually send requests to the API service.</p>
<form id="reqform">
    <label for="networkconnectionkey">Network Connection Key:</label>
    <input type="text" id="networkconnectionkey" placeholder="Network Connection Key" />
    <label for="endpoint">API Endpoint:</label>
    <select id="endpoint">
        <option selected>Choose an endpoint</option>
        <option value="ping">ping</option>
        <option value="pair">pair</option>
        <option value="database">database</option>
    </select>
    <label for="reqbody">Request Body (JSON):</label>
    <textarea id="reqbody" placeholder="Request Body"></textarea>
    <input type="submit" value="Send Request" />
</form>
<p><b>Output:</b></p>
<iframe src="about:blank" id="outframe" name="outframe"></iframe>
</main>
<script>
    var form = document.getElementById("reqform");
    var endpointDropdown = document.getElementById("endpoint");
    var reqBodyText = document.getElementById("reqbody");

    function submitForm(event) {
        event.preventDefault();
        var src = "./" + endpointDropdown.value;
        var body = reqBodyText.value;
        if (body == "") {
            body = "{}";
        }
        var xhr = new XMLHttpRequest();
        xhr.open("POST", src);
        xhr.onreadystatechange = handler;
        xhr.responseType = 'blob';
        xhr.setRequestHeader("Content-type", "application/json");
        xhr.setRequestHeader("postalpoint-lan-key", document.getElementById("networkconnectionkey").value);
        xhr.send(body);
    }
    function handler() {
        if (this.readyState == this.DONE) {
            document.getElementById("outframe").src = URL.createObjectURL(this.response);
        }
    }
    function showSampleBody() {
        switch (endpointDropdown.value) {
            case "pair":
                reqBodyText.value = "{\\n  \\"confirmCode\\": \\"123456\\"\\n}";
                break;
            case "database":
                reqBodyText.value = "{\\n  \\"type\\": \\"query\\",\\n  \\"query\\": \\"SELECT * FROM \`mailboxes\` WHERE \`number\` = ?;\\",\\n  \\"replace\\": [\\"1\\"]\\n}";
                break;
            case "":
            case "ping":
            default:
                reqBodyText.value = "{}";
                break;
        }
    }
    form.addEventListener("submit", submitForm);
    endpointDropdown.addEventListener("change", showSampleBody);
    showSampleBody();
</script>
</body>
</html>`;
    return indexPage;
}