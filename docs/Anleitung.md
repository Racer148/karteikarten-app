# Karteikarten – Anleitung

Die App zeigt die Karteikarten aus deinem Obsidian-Vault auf dem iPhone und schreibt den Lernstand zurück. Das funktioniert genau wie im Plugin Spaced Repetition (SM-2-OSR). Mac und iPhone tauschen sich über dein privates GitHub-Repo aus, in dem der Vault liegt.

## 1. Schlüssel anlegen (einmal, am Mac)

1. Auf github.com oben rechts aufs Profilbild → **Settings** → ganz unten **Developer settings** → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
2. Einen Namen vergeben, z. B. „Karteikarten iPhone“. Bei **Expiration** die Laufzeit wählen, etwa ein Jahr.
3. **Repository access** → **Only select repositories** → das Repo deines Vaults auswählen.
4. **Permissions** → **Repository permissions** → **Contents**: **Read and write**. Sonst nichts ändern.
5. **Generate token**. Den Schlüssel (`github_pat_…`) gleich kopieren, z. B. über die Passwörter-App auf das iPhone. GitHub zeigt ihn nur einmal.

Der Schlüssel darf nur dieses eine Repo lesen und schreiben. Läuft er ab, meldet die App „Schlüssel ungültig, neu eintragen“. Dann legst du einen neuen an und trägst ihn ein. Deine noch nicht hochgeladenen Bewertungen bleiben dabei erhalten.

## 2. App auf den Home-Bildschirm legen

1. Die Adresse der App in **Safari** öffnen.
2. **Teilen** → **Zum Home-Bildschirm** → **Hinzufügen**.
3. Die App **vom Home-Bildschirm aus** öffnen und erst dort einrichten: Repo (`benutzer/repo`) und Schlüssel eintragen, dann **Verbinden**.

Safari und die App auf dem Home-Bildschirm haben getrennte Speicher. Richtest du die App in Safari ein, kennt die Home-Bildschirm-App den Schlüssel nicht.

Nach dem ersten Laden geht alles auch offline. Bewertungen werden gesammelt und hochgeladen, sobald wieder Netz da ist.

## 3. Lernen

- **Karte antippen:** zeigt die Antwort. „Details“ klappst du mit einem Tipp darauf auf.
- **Nach rechts wischen:** Gut. **Nach links wischen:** Nochmal. Die Bewertung zählt, sobald die Fläche unter der Karte kräftig gefärbt ist, oder bei einem schnellen Wisch. Ziehst du die Karte vorher zurück, passiert nichts.
- **Schwer** und **Einfach** gibt es über die Knöpfe unter der Karte.
- **Am Mac im Browser:** Karte anklicken oder Leertaste, bewerten mit den Tasten 1 bis 4 oder mit zwei Fingern auf dem Trackpad wischen.

## 4. Mac und iPhone abwechselnd nutzen

- **Faustregel:** Bevor du am Mac lernst, in Obsidian einmal **Pull** ausführen (Befehlspalette: „Obsidian Git: Pull“). Obsidian holt sich zusätzlich alle 10 Minuten den Stand von GitHub.
- Das iPhone lädt beim Öffnen der App, beim Zurückkehren in die App und nach dem Lernen. Mit einem Tipp auf die obere Leiste startest du den Abgleich von Hand.
- Die obere Leiste zeigt den Stand:
  - **✓ alles hochgeladen**: alles ist auf GitHub.
  - **↑ 3 nicht hochgeladen**: Bewertungen warten auf Netz.
  - **offline**: kein Netz. Lernen geht trotzdem.

## 5. „Handy-Bewertung verworfen“

Lernst du dieselbe Karte auf beiden Geräten, bevor sie sich abgeglichen haben, gilt **die Bewertung, die zuerst auf GitHub ankommt**. Die andere wird nicht hineingemischt. Meist ist das die vom Mac. Die App meldet das so:

- „Karte war schon am Mac gelernt, Handy-Bewertung verworfen“: Am Mac wurde die Karte schon bewertet. Dieser Stand bleibt.
- „Karte wurde am Mac geändert oder gelöscht, Handy-Bewertung verworfen“: Der Text der Karte hat sich geändert, deshalb findet die App sie nicht mehr.

Es geht nichts kaputt. Die Karte kommt einfach zum nächsten Termin wieder.

## 6. Git-Konflikt in Obsidian

Selten bearbeiten Mac und iPhone dieselbe Zeile, bevor Obsidian gezogen hat. Dann meldet obsidian-git einen Konflikt, und in der Notiz stehen Markierungen wie diese:

```
<<<<<<< HEAD
<!--SR:!2027-01-10,17,250-->
=======
<!--SR:!2027-01-12,19,250-->
>>>>>>> origin/main
```

So löst du ihn:

1. Die Notiz öffnen und von jedem Block **eine** SR-Zeile behalten. Wenn du unsicher bist, nimm die untere (GitHub-Stand). Die Zeilen mit `<<<<<<<`, `=======` und `>>>>>>>` löschen.
2. In obsidian-git **Commit-and-sync** ausführen.

Bis der Konflikt gelöst ist, findet die App die betroffene Karte nicht. Ihre Bewertungen vom Handy werden dann verworfen und gemeldet.

## Was die App nie tut

- Sie ändert nur die Lernstand-Kommentare (`<!--SR:…-->`), keinen anderen Text.
- Sie liest nichts aus `Material/`, `Abschriften/`, `_System/Exporte/` oder Excalidraw-Dateien.
- Sie spricht nur mit `api.github.com`. Der Schlüssel bleibt auf dem iPhone.

Alle GitHub-Pages-Seiten desselben Kontos teilen sich einen Ursprung (`<konto>.github.io`) und könnten den gespeicherten Schlüssel lesen; veröffentliche unter diesem Konto daher keine weiteren Pages-Seiten mit fremdem Code oder widerrufe den Schlüssel, wenn du es doch tust.
